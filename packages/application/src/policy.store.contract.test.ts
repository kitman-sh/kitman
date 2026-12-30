import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId, type PolicyLevel, type PolicyName, type PolicyScope } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { auditEvents, missions, organizations, questions, runs, teamMembers, teams, users, visions } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { and, asc, eq, inArray, like, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { ApplicationError } from './errors'
import { PolicyStore, PolicyStoreLive } from './policy.store'
import type { TeamResourceActor } from './team-resource'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `policy-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const otherTeamId = `${id}-other-team`

const parentRunId = `${id}-parent-run`

const childRunId = `${id}-child-run`

const siblingRunId = `${id}-sibling-run`

const otherTeamRunId = `${id}-other-team-run`

/** In the other Team, started by the Child Run's program. */
const startedRunId = `${id}-started-run`

const startedChildRunId = `${id}-started-child-run`

/** With no Task, for a private Mission or Vision no one is a member of, each with a Run it started. */
const privateScopes = [
  { field: 'mission', table: missions },
  { field: 'vision', table: visions }
].map(({ field, table }) => ({
  field,
  table,
  scopeId: `${id}-private-${field}`,
  runId: `${id}-private-${field}-run`,
  startedId: `${id}-private-${field}-started-run`
}))

const person = (name: string, workspaceRole: string) => {
  const userId = `${id}-${name}`

  return { actorType: 'human' as const, actorId: userId, userId, workspaceRole }
}

/** A member of `teamId`, who started none of the Runs. */
const member = person('member', 'member')

/** Started every Run, in no Team. */
const starter = person('starter', 'member')

/** Asked one of the parent Run's Questions. */
const addressee = person('addressee', 'member')

const outsider = person('outsider', 'member')

const admin = person('admin', 'admin')

const people = [member, starter, addressee, outsider, admin].map(actor => actor.userId)

const agents: readonly TeamResourceActor[] = [
  { actorType: 'agent', actorId: `${id}-agent`, workspaceRole: 'owner' },
  { ...admin, actorType: 'delegated_agent', actorId: `${id}-delegated` }
]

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

  for (const run of [
    { id: parentRunId, teamId },
    { id: childRunId, teamId, parentRunId },
    { id: siblingRunId, teamId },
    { id: otherTeamRunId, teamId: otherTeamId },
    { id: startedRunId, teamId: otherTeamId, startedByRunId: childRunId },
    { id: startedChildRunId, teamId: otherTeamId, parentRunId: startedRunId },
    ...privateScopes.flatMap(({ runId, startedId }) => [
      { id: runId, teamId },
      { id: startedId, teamId: otherTeamId, startedByRunId: runId }
    ])
  ])
    yield* db.insert(runs).values({
      ...run,
      workspaceId,
      loopId: 'build',
      resourceVersion: 1,
      claimable: false,
      status: 'running',
      triggerJson: {
        event: 'manual.requested',
        eventId: run.id,
        occurredAt: now.toISOString(),
        metadata: { requestedByUserId: starter.userId }
      },
      // SAFETY: nothing here reads the Run's state.
      stateJson: {} as never,
      createdAt: now,
      updatedAt: now
    })

  for (const { field, table, scopeId, runId } of privateScopes) {
    yield* db.insert(table).values({ id: scopeId, workspaceId, name: scopeId, status: 'active', visibility: 'private' })
    yield* db
      .update(runs)
      .set({ contextJson: sql`jsonb_build_object(${field}::text, jsonb_build_object('id', ${scopeId}::text))` })
      .where(eq(runs.id, runId))
  }

  yield* db.insert(questions).values({
    id: `${id}-question`,
    workspaceId,
    teamId,
    runId: parentRunId,
    stepKey: 'plan',
    waitId: `${id}-wait`,
    prompt: 'Which one?',
    responderPolicyJson: { eligibleMemberIds: [addressee.userId], allowWorkspaceAdmins: true },
    status: 'open',
    createdAt: now,
    updatedAt: now
  })
})

const ofWorkspace: PolicyScope = { level: 'workspace' }

const ofTeam: PolicyScope = { teamId }

const ofRun: PolicyScope = { runId: parentRunId }

contract('Policies against Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

  const runtime = ManagedRuntime.make(Layer.provideMerge(PolicyStoreLive, KitmanDbLive.pipe(Layer.provide(client))))

  const run = <A, E>(effect: Effect.Effect<A, E, PolicyStore | KitmanDb>) =>
    Effect.promise(() => runtime.runPromise(effect))

  const refusal = <A>(effect: Effect.Effect<A, Error, PolicyStore>) =>
    run(Effect.flip(effect)).pipe(Effect.map(error => (error instanceof ApplicationError ? error.code : error.message)))

  const change = (
    kind: 'block' | 'unblock',
    scope: PolicyScope,
    actor: TeamResourceActor,
    policy: PolicyName = 'webSearch'
  ) => PolicyStore.use((store): Effect.Effect<unknown, Error> => store[kind]({ workspaceId, scope, policy, actor }))

  const blockedFor = (runId: string) => run(PolicyStore.use(store => store.blockedForRun(runId)))

  const levelsShown = (scope: PolicyScope) =>
    run(PolicyStore.use(store => store.list({ workspaceId, scope }))).pipe(
      Effect.map(items => items.map(item => item.level))
    )

  const audited = run(
    KitmanDb.use(db =>
      db
        .select({ action: auditEvents.action, entityType: auditEvents.entityType, entityId: auditEvents.entityId })
        .from(auditEvents)
        .where(and(eq(auditEvents.workspaceId, workspaceId), like(auditEvents.action, 'policy.%')))
        .orderBy(asc(auditEvents.createdAt), asc(auditEvents.id))
    )
  )

  /** Blocks at the scope while `during` runs. */
  const whileBlocked = <A, E>(scope: PolicyScope, during: Effect.Effect<A, E>, policy?: PolicyName) =>
    Effect.acquireUseRelease(
      run(change('block', scope, admin, policy)),
      () => during,
      () => run(change('unblock', scope, admin, policy))
    )

  beforeAll(() => runtime.runPromise(seed))

  afterAll(() =>
    runtime
      .runPromise(
        KitmanDb.use(db =>
          Effect.gen(function* () {
            yield* db.delete(questions).where(eq(questions.workspaceId, workspaceId))
            yield* db.delete(runs).where(eq(runs.workspaceId, workspaceId))
            yield* db.delete(organizations).where(eq(organizations.id, workspaceId))
            yield* db.delete(users).where(inArray(users.id, people))
          })
        )
      )
      .then(() => runtime.dispose())
  )

  it.live('allows web search while no level blocks it', () =>
    Effect.gen(function* () {
      for (const runId of [parentRunId, childRunId, siblingRunId, otherTeamRunId])
        expect(yield* blockedFor(runId)).toEqual({})
    })
  )

  it.live('blocks web search at the Workspace, a Team and a Run in turn for the Runs below, naming the level', () =>
    Effect.gen(function* () {
      const blockedRuns = Effect.gen(function* () {
        const found: Partial<Record<string, PolicyLevel>> = {}

        for (const [name, runId] of Object.entries({
          parent: parentRunId,
          child: childRunId,
          sibling: siblingRunId,
          otherTeam: otherTeamRunId,
          started: startedRunId,
          startedChild: startedChildRunId
        })) {
          const { webSearch } = yield* blockedFor(runId)

          if (webSearch !== undefined) found[name] = webSearch.level
        }

        return found
      })

      expect(yield* whileBlocked(ofWorkspace, blockedRuns)).toEqual({
        parent: 'workspace',
        child: 'workspace',
        sibling: 'workspace',
        otherTeam: 'workspace',
        started: 'workspace',
        startedChild: 'workspace'
      })
      expect(yield* whileBlocked(ofTeam, blockedRuns)).toEqual({
        parent: 'team',
        child: 'team',
        sibling: 'team',
        started: 'team',
        startedChild: 'team'
      })
      expect(yield* whileBlocked(ofRun, blockedRuns)).toEqual({
        parent: 'run',
        child: 'run',
        started: 'run',
        startedChild: 'run'
      })
      expect(yield* whileBlocked({ teamId: otherTeamId }, blockedRuns)).toEqual({
        otherTeam: 'team',
        started: 'team',
        startedChild: 'team'
      })
      expect(yield* blockedRuns).toEqual({})
    })
  )

  it.live('blocks subscription logins at its own levels, apart from web search', () =>
    whileBlocked(
      ofTeam,
      whileBlocked(
        ofRun,
        Effect.gen(function* () {
          expect(yield* blockedFor(childRunId)).toEqual({
            webSearch: { level: 'run' },
            subscriptions: { level: 'team' }
          })
          expect(yield* blockedFor(siblingRunId)).toEqual({ subscriptions: { level: 'team' } })
          expect(yield* blockedFor(otherTeamRunId)).toEqual({})
        })
      ),
      'subscriptions'
    )
  )

  it.live('names the highest level that blocks, and shows each one', () =>
    whileBlocked(
      ofRun,
      whileBlocked(
        ofTeam,
        Effect.gen(function* () {
          expect(yield* blockedFor(childRunId)).toEqual({ webSearch: { level: 'team' } })

          yield* whileBlocked(
            ofWorkspace,
            Effect.gen(function* () {
              expect(yield* blockedFor(childRunId)).toEqual({ webSearch: { level: 'workspace' } })
              expect(yield* levelsShown({ runId: childRunId })).toEqual(['workspace', 'team', 'run'])
              expect(yield* levelsShown({ runId: siblingRunId })).toEqual(['workspace', 'team'])
              expect(yield* levelsShown(ofTeam)).toEqual(['workspace', 'team'])
              expect(yield* levelsShown({ teamId: otherTeamId })).toEqual(['workspace'])
              expect(yield* levelsShown(ofWorkspace)).toEqual(['workspace'])
            })
          )
        })
      )
    )
  )

  it.live('shows the blocks of one level from the highest Run down, whichever was set first', () =>
    whileBlocked(
      { runId: startedChildRunId },
      whileBlocked(
        { runId: startedRunId },
        whileBlocked(
          ofRun,
          whileBlocked(
            { teamId: otherTeamId },
            whileBlocked(
              ofTeam,
              Effect.gen(function* () {
                const shown = yield* run(
                  PolicyStore.use(store => store.list({ workspaceId, scope: { runId: startedChildRunId } }))
                )

                expect(shown.map(item => item.runId ?? item.teamId)).toEqual([
                  teamId,
                  otherTeamId,
                  parentRunId,
                  startedRunId,
                  startedChildRunId
                ])
              })
            )
          )
        )
      )
    )
  )

  it.live('shows that a Team hidden from who asks blocks a Run it started, and nothing more', () =>
    whileBlocked(
      ofRun,
      whileBlocked(
        ofTeam,
        Effect.gen(function* () {
          const shown = yield* run(
            PolicyStore.use(store =>
              store.list({ workspaceId, scope: { runId: startedRunId }, hiddenTeamIds: new Set([teamId]) })
            )
          )

          expect(shown).toEqual([
            { policy: 'webSearch', level: 'team' },
            { policy: 'webSearch', level: 'run' }
          ])
        })
      )
    )
  )

  it.live('shows that a Run of a private Mission or Vision blocks a Run it started, and nothing more', () =>
    Effect.gen(function* () {
      for (const { runId, startedId } of privateScopes) {
        const shownTo = (reader: { readonly userId: string }) =>
          run(
            PolicyStore.use(store => store.list({ workspaceId, scope: { runId: startedId } })).pipe(
              Effect.provideService(TeamReader, { person: reader.userId })
            )
          )

        const scopes: readonly PolicyScope[] = [ofTeam, { runId }, { runId: startedId }]

        const [toOutsider, toStarter] = yield* scopes.reduceRight(
          (during, scope) => whileBlocked(scope, during),
          Effect.all([shownTo(outsider), shownTo(starter)])
        )

        const blocker = {
          policy: 'webSearch',
          blockedByActorType: 'human',
          blockedByActorId: admin.userId,
          blockedAt: expect.any(String)
        }

        const own = { ...blocker, level: 'run', runId: startedId }

        expect(toOutsider).toEqual([{ policy: 'webSearch', level: 'team' }, { policy: 'webSearch', level: 'run' }, own])
        expect(toStarter).toEqual([{ ...blocker, level: 'team', teamId }, { ...blocker, level: 'run', runId }, own])
      }
    })
  )

  it.live("finds no call a Team or a Run can make that lifts its Workspace's block", () =>
    whileBlocked(
      ofWorkspace,
      Effect.gen(function* () {
        for (const actor of [member, starter, addressee]) {
          expect(yield* refusal(change('unblock', ofWorkspace, actor))).toBe('forbidden')
          yield* Effect.ignore(run(Effect.exit(change('unblock', ofTeam, actor))))
          yield* Effect.ignore(run(Effect.exit(change('unblock', ofRun, actor))))
        }

        // Even an admin's call at a lower level lifts only that level's own block.
        for (const scope of [ofTeam, ofRun]) {
          expect(yield* refusal(change('unblock', scope, admin))).toBe('not_found')
          yield* run(change('block', scope, admin))
          yield* run(change('unblock', scope, admin))
        }

        for (const runId of [parentRunId, childRunId, siblingRunId, otherTeamRunId])
          expect(yield* blockedFor(runId)).toEqual({ webSearch: { level: 'workspace' } })
      })
    )
  )

  it.live("finds no call a Child Run can make that lifts its parent Run's block", () =>
    whileBlocked(
      ofRun,
      Effect.gen(function* () {
        expect(yield* refusal(change('unblock', { runId: childRunId }, starter))).toBe('not_found')
        expect(yield* blockedFor(childRunId)).toEqual({ webSearch: { level: 'run' } })
      })
    )
  )

  it.live('refuses every change by an agent or a delegated agent, whoever delegated it', () =>
    Effect.gen(function* () {
      for (const actor of agents)
        for (const scope of [ofWorkspace, ofTeam, ofRun]) {
          expect(yield* refusal(change('block', scope, actor))).toBe('forbidden')
          expect(yield* blockedFor(parentRunId)).toEqual({})
          yield* whileBlocked(
            scope,
            Effect.gen(function* () {
              expect(yield* refusal(change('unblock', scope, actor))).toBe('forbidden')
              expect(yield* blockedFor(parentRunId)).toHaveProperty('webSearch')
            })
          )
        }
    })
  )

  it.live("takes an owner or admin for the Workspace, and who may change a Team's network hosts for the Team", () =>
    Effect.gen(function* () {
      expect(yield* refusal(change('block', ofWorkspace, member))).toBe('forbidden')
      expect(yield* refusal(change('block', ofTeam, outsider))).toBe('forbidden')
      expect(yield* refusal(change('block', { teamId: otherTeamId }, member))).toBe('forbidden')

      yield* run(change('block', ofTeam, member))
      yield* run(change('unblock', ofTeam, member))
    })
  )

  it.live('takes who may answer its Questions for a Run', () =>
    Effect.gen(function* () {
      for (const actor of [outsider, member]) expect(yield* refusal(change('block', ofRun, actor))).toBe('forbidden')

      for (const actor of [starter, addressee, admin]) {
        yield* run(change('block', ofRun, actor))
        yield* run(change('unblock', ofRun, actor))
      }

      expect(yield* refusal(change('block', { runId: siblingRunId }, addressee))).toBe('forbidden')
    })
  )

  it.live("hides a Team, and its Runs, the actor can't see, and what is in no Workspace of theirs", () =>
    Effect.gen(function* () {
      const actor = { ...starter, hiddenTeamIds: new Set([teamId]) }

      for (const scope of [ofTeam, ofRun]) {
        expect(yield* refusal(change('block', scope, actor))).toBe('not_found')
        expect(
          yield* refusal(
            PolicyStore.use(store => store.list({ workspaceId, scope, hiddenTeamIds: actor.hiddenTeamIds }))
          )
        ).toBe('not_found')
        expect(
          yield* refusal(
            PolicyStore.use(store =>
              store.block({ workspaceId: `${id}-elsewhere`, scope, policy: 'webSearch', actor: admin })
            )
          )
        ).toBe('not_found')
      }
    })
  )

  it.live('blocks once however often it is asked, and audits each change at its level', () =>
    Effect.gen(function* () {
      const before = (yield* audited).length

      for (const scope of [ofWorkspace, ofTeam, ofRun]) {
        yield* run(change('block', scope, admin))
        yield* run(change('block', scope, admin))
        yield* run(change('unblock', scope, admin))
        expect(yield* refusal(change('unblock', scope, admin))).toBe('not_found')
      }

      const entities = [
        { entityType: 'workspace', entityId: workspaceId },
        { entityType: 'team', entityId: teamId },
        { entityType: 'run', entityId: parentRunId }
      ]

      expect((yield* audited).slice(before)).toEqual(
        entities.flatMap(entity => [
          { action: 'policy.blocked', ...entity },
          { action: 'policy.unblocked', ...entity }
        ])
      )
    })
  )
})
