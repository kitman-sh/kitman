import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { createId } from '@kitman/core'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import { InboxQueries, MissionCommands, MissionQueries, TeamCommands } from './application'
import { AutoPostNotAllowed, PeopleOnly, UserId, type Actor, type MissionId } from './domain'
import { TasksLive } from './infrastructure'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `mission-auto-post-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const member = (workspaceId: string, name: string, role = 'member') =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const userId = UserId.make(`${workspaceId}-${name}`)

    yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
      VALUES (${userId}, ${name}, ${`${userId}@example.com`}, true, now(), now())`
    yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
      VALUES (${`${userId}-member`}, ${workspaceId}, ${userId}, ${role}, now())`

    return userId
  })

/** A Run acting for `deliveryOwner`, as an agent. */
const runFor = (workspaceId: string, deliveryOwner: UserId) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const runId = `${workspaceId}-run-${createId()}`
    const trigger = JSON.stringify({ metadata: { requestedByUserId: deliveryOwner } })

    yield* sql`INSERT INTO runs (id, workspace_id, loop_id, status, trigger_json, state_json, resource_version, claimable, created_at)
      VALUES (${runId}, ${workspaceId}, 'pm', 'running', ${trigger}::jsonb, '{}'::jsonb, 1, false, now())`

    const actor: Actor = { type: 'agent', id: `run:${runId}` }

    return { runId, actor, deliveryOwnerId: deliveryOwner }
  })

/** Records the Run as the Mission's pm-mission Child Run, as pm-loop does. */
const driving = (missionId: MissionId, runId: string, column: 'pm_child_run_id' | 'pm_run_id' = 'pm_child_run_id') =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient

    yield* sql`UPDATE missions SET ${sql(column)} = ${runId} WHERE id = ${missionId}`
  })

/** A Mission led by Ada, with Ben, Cy and Dee, an admin, in its Workspace. */
const workspace = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const workspaceId = `${id}-${name}`

    yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, ${name}, ${workspaceId}, now())`

    const ada = yield* member(workspaceId, 'ada')
    const ben = yield* member(workspaceId, 'ben')
    const cy = yield* member(workspaceId, 'cy')
    const dee = yield* member(workspaceId, 'dee', 'admin')
    const asAda: Actor = { type: 'human', id: ada }

    yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name, member: ada, actor: asAda })

    const mission = yield* (yield* MissionCommands).create({ workspaceId, name: 'Launch', actor: asAda })
    const target = { workspaceId, projectId: mission.id }

    return { workspaceId, ada, ben, cy, dee, asAda, target }
  })

const writtenFrom = { runs: 6, taskChanges: 9 }

const draft = (draftKey: string) => ({
  agent: 'PM',
  draftKey,
  health: 'at_risk' as const,
  note: 'API Runs fail.',
  writtenFrom
})

const inboxOf = (workspaceId: string, userId: UserId) =>
  Effect.flatMap(InboxQueries, inbox => inbox.items({ workspaceId, userId, filter: 'inbox' }))

const human = (userId: UserId): Actor => ({ type: 'human', id: userId })

contract('Mission PM auto-post on Postgres', () => {
  layer(Layer.provideMerge(TasksLive, client), { timeout: 60_000 })(it => {
    it.effect(
      "posts a granted draft from the Mission's pm-mission Child Run at once, as the PM's, naming the grantor",
      () =>
        Effect.gen(function* () {
          const { workspaceId, ada, cy, target } = yield* workspace('Child')
          const commands = yield* MissionCommands
          const queries = yield* MissionQueries
          const pm = yield* runFor(workspaceId, cy)

          yield* driving(target.projectId, pm.runId)

          const grant = yield* commands.setAutoPost({ ...target, actor: human(ada), on: true })

          expect(grant).toMatchObject({ on: true, grantedBy: ada })

          const posted = yield* commands.draftUpdate({ ...target, ...pm, ...draft('health-1') })

          expect(posted.postedAt).toBeDefined()
          expect(posted.autoPosted).toEqual({ grantId: grant.grantId, grantedBy: ada })

          const [update] = (yield* queries.updates(target)).items

          expect(update).toMatchObject({
            id: posted.id,
            draftedBy: { kind: 'agent', agent: 'PM', runId: pm.runId },
            autoPosted: { grantId: grant.grantId, grantedBy: ada },
            health: 'at_risk'
          })
          expect(update?.approvedBy).toBeUndefined()
          expect((yield* queries.get(target)).health).toBe('at_risk')
          expect(yield* inboxOf(workspaceId, ada)).toEqual([])
          expect((yield* commands.draftUpdate({ ...target, ...pm, ...draft('health-1') })).id).toBe(posted.id)
        })
    )

    it.effect("names the admin who granted it, and posts from a standalone Mission's PM Run", () =>
      Effect.gen(function* () {
        const { workspaceId, cy, dee, target } = yield* workspace('Admin')
        const commands = yield* MissionCommands
        const pm = yield* runFor(workspaceId, cy)

        yield* driving(target.projectId, pm.runId, 'pm_run_id')
        yield* commands.setAutoPost({ ...target, actor: human(dee), on: true })

        expect(yield* (yield* MissionQueries).autoPost(target)).toMatchObject({ on: true, grantedBy: dee })

        const posted = yield* commands.draftUpdate({ ...target, ...pm, ...draft('admin-1') })

        expect(posted.autoPosted?.grantedBy).toBe(dee)
      })
    )

    it.effect('posts a granted PM draft for a Mission with no lead and nobody to approve, with no Inbox item', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, ben, cy, dee, asAda, target } = yield* workspace('Leadless')
        const commands = yield* MissionCommands
        const pm = yield* runFor(workspaceId, cy)
        const { deliveryOwnerId: _, ...pmWithoutOwner } = pm

        yield* commands.update({ ...target, leadId: null, actor: asAda })
        yield* driving(target.projectId, pm.runId)
        yield* commands.setAutoPost({ ...target, actor: human(dee), on: true })

        const posted = yield* commands.draftUpdate({ ...target, ...pmWithoutOwner, ...draft('leadless-1') })

        expect(posted.autoPosted?.grantedBy).toBe(dee)
        expect((yield* (yield* MissionQueries).updates(target)).items.map(update => update.id)).toEqual([posted.id])

        for (const person of [ada, ben, cy, dee]) expect(yield* inboxOf(workspaceId, person)).toEqual([])
      })
    )

    it.effect(
      "keeps a non-PM Run's draft and another Mission's PM's draft waiting while this Mission has a grant",
      () =>
        Effect.gen(function* () {
          const { workspaceId, ada, cy, asAda, target } = yield* workspace('Others')
          const commands = yield* MissionCommands
          const other = yield* commands.create({ workspaceId, name: 'Other', actor: asAda })
          const otherPm = yield* runFor(workspaceId, cy)
          const ownPm = yield* runFor(workspaceId, cy)
          const stranger = yield* runFor(workspaceId, cy)

          yield* driving(target.projectId, ownPm.runId)
          yield* driving(other.id, otherPm.runId)
          yield* commands.setAutoPost({ ...target, actor: human(ada), on: true })

          const fromStranger = yield* commands.draftUpdate({ ...target, ...stranger, ...draft('stranger-1') })
          const fromOtherPm = yield* commands.draftUpdate({ ...target, ...otherPm, ...draft('other-pm-1') })

          for (const waiting of [fromStranger, fromOtherPm]) {
            expect(waiting.postedAt).toBeUndefined()
            expect(waiting.autoPosted).toBeUndefined()
            expect(waiting.addresseeId).toBe(ada)
          }

          expect((yield* (yield* MissionQueries).updates(target)).items).toEqual([])
          expect(yield* inboxOf(workspaceId, ada)).toHaveLength(2)
        })
    )

    it.effect("lapses the grant when the Mission's lead changes, so the PM's next draft waits for the new lead", () =>
      Effect.gen(function* () {
        const { workspaceId, ada, ben, cy, asAda, target } = yield* workspace('Lapse')
        const commands = yield* MissionCommands
        const pm = yield* runFor(workspaceId, cy)
        const sql = yield* PgClient.PgClient

        yield* driving(target.projectId, pm.runId)
        yield* commands.setAutoPost({ ...target, actor: human(ada), on: true })

        const before = yield* commands.draftUpdate({ ...target, ...pm, ...draft('lapse-1') })

        yield* commands.update({ ...target, leadId: ben, actor: asAda })

        expect((yield* (yield* MissionQueries).autoPost(target)).on).toBe(false)

        const lapsed = yield* sql`SELECT revoked_by_user_id, revoked_reason FROM mission_pm_post_grants
          WHERE mission_id = ${target.projectId}`

        expect(lapsed).toEqual([{ revoked_by_user_id: null, revoked_reason: "The Mission's lead changed" }])

        const after = yield* commands.draftUpdate({ ...target, ...pm, ...draft('lapse-2') })

        expect(after.postedAt).toBeUndefined()
        expect(after.addresseeId).toBe(ben)
        expect((yield* (yield* MissionQueries).updates(target)).items.map(update => update.id)).toEqual([before.id])
      })
    )

    it.effect("lapses an admin's grant when the Mission's lead leaves, so the PM's next draft waits", () =>
      Effect.gen(function* () {
        const { workspaceId, ada, cy, dee, target } = yield* workspace('Departed')
        const commands = yield* MissionCommands
        const pm = yield* runFor(workspaceId, cy)
        const sql = yield* PgClient.PgClient

        yield* driving(target.projectId, pm.runId)
        yield* commands.setAutoPost({ ...target, actor: human(dee), on: true })
        yield* commands.releaseAddressee({ userId: ada })
        yield* sql`DELETE FROM users WHERE id = ${ada}`

        expect((yield* (yield* MissionQueries).autoPost(target)).on).toBe(false)

        const lapsed = yield* sql`SELECT revoked_by_user_id, revoked_reason FROM mission_pm_post_grants
          WHERE mission_id = ${target.projectId}`

        expect(lapsed).toEqual([{ revoked_by_user_id: null, revoked_reason: "The Mission's lead left" }])
        expect((yield* commands.draftUpdate({ ...target, ...pm, ...draft('departed-1') })).postedAt).toBeUndefined()
      })
    )

    it.effect(
      'refuses an agent and a person who is neither the lead nor an admin, and a revoke keeps posted Updates',
      () =>
        Effect.gen(function* () {
          const { workspaceId, ada, ben, cy, target } = yield* workspace('Refused')
          const commands = yield* MissionCommands
          const pm = yield* runFor(workspaceId, cy)

          expect(yield* Effect.flip(commands.setAutoPost({ ...target, actor: pm.actor, on: true }))).toBeInstanceOf(
            PeopleOnly
          )
          expect(yield* Effect.flip(commands.setAutoPost({ ...target, actor: human(ben), on: true }))).toBeInstanceOf(
            AutoPostNotAllowed
          )
          expect((yield* (yield* MissionQueries).autoPost(target)).on).toBe(false)

          yield* driving(target.projectId, pm.runId)
          yield* commands.setAutoPost({ ...target, actor: human(ada), on: true })

          const posted = yield* commands.draftUpdate({ ...target, ...pm, ...draft('revoke-1') })

          expect(yield* commands.setAutoPost({ ...target, actor: human(ada), on: false })).toEqual({
            projectId: target.projectId,
            on: false
          })
          expect((yield* (yield* MissionQueries).updates(target)).items.map(update => update.id)).toEqual([posted.id])
          expect((yield* commands.draftUpdate({ ...target, ...pm, ...draft('revoke-2') })).postedAt).toBeUndefined()
        })
    )
  })
})
