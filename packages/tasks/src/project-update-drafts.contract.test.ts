import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { createId } from '@kitman/core'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import { InboxQueries, MissionCommands, MissionQueries, TeamCommands, VisionCommands } from './application'
import { DraftNotFound, NoDraftRecipient, PeopleOnly, UserId, type Actor } from './domain'
import { TasksLive } from './infrastructure'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `mission-drafts-${createId()}`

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

const inboxOf = (workspaceId: string, userId: UserId) =>
  Effect.flatMap(InboxQueries, inbox => inbox.items({ workspaceId, userId, filter: 'inbox' }))

const human = (userId: UserId): Actor => ({ type: 'human', id: userId })

contract('Mission Update drafts on Postgres', () => {
  layer(Layer.provideMerge(TasksLive, client), { timeout: 60_000 })(it => {
    it.effect("addresses an agent's draft to the Mission's lead, and leaves health and Updates as they were", () =>
      Effect.gen(function* () {
        const { workspaceId, ada, cy, target } = yield* workspace('Lead')
        const run = yield* runFor(workspaceId, cy)
        const queries = yield* MissionQueries

        const draft = yield* (yield* MissionCommands).draftUpdate({
          ...target,
          ...run,
          agent: 'PM',
          draftKey: 'health-changed-1',
          health: 'off_track',
          note: 'Two Runs failed on the API.',
          writtenFrom
        })

        expect(draft).toMatchObject({
          addresseeId: ada,
          draftedBy: { kind: 'agent', agent: 'PM', runId: run.runId }
        })
        expect((yield* queries.get(target)).health).toBeUndefined()
        expect((yield* queries.updates(target)).items).toEqual([])
        expect((yield* queries.drafts({ ...target, addresseeId: ada })).items.map(item => item.id)).toEqual([draft.id])
        expect((yield* inboxOf(workspaceId, ada)).map(item => [item.subject, item.action])).toEqual([
          [{ kind: 'mission_update', id: draft.id }, 'review']
        ])
        expect(yield* inboxOf(workspaceId, cy)).toEqual([])
      })
    )

    it.effect("skips a Vision owner who cannot see a private Mission for the Run's Delivery Owner", () =>
      Effect.gen(function* () {
        const { workspaceId, ben, cy, asAda, target } = yield* workspace('Private')
        const commands = yield* MissionCommands
        const visions = yield* VisionCommands
        const vision = yield* visions.create({ workspaceId, name: 'Grow', ownerId: ben, actor: asAda })

        yield* visions.linkProject({ workspaceId, visionId: vision.id, projectId: target.projectId, actor: asAda })
        yield* commands.update({ ...target, visibility: 'private', leadId: null, actor: asAda })
        yield* commands.addMember({ ...target, userId: cy, actor: asAda })

        const run = yield* runFor(workspaceId, cy)

        const draft = yield* commands.draftUpdate({
          ...target,
          ...run,
          draftKey: 'k',
          health: 'on_track',
          note: 'Quiet.',
          writtenFrom
        })

        expect(draft.addresseeId).toBe(cy)
        expect(yield* inboxOf(workspaceId, ben)).toEqual([])
      })
    )

    it.effect('refuses with NoDraftRecipient and stores nothing when nobody eligible can see the Mission', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, ben, asAda, target } = yield* workspace('Nobody')
        const commands = yield* MissionCommands

        yield* commands.update({ ...target, visibility: 'private', leadId: null, actor: asAda })

        const run = yield* runFor(workspaceId, ben)

        const refused = yield* Effect.flip(
          commands.draftUpdate({ ...target, ...run, draftKey: 'k', health: 'on_track', note: 'Quiet.', writtenFrom })
        )

        expect(refused).toEqual(new NoDraftRecipient({ projectId: target.projectId }))
        expect((yield* (yield* MissionQueries).drafts({ ...target, addresseeId: ben })).items).toEqual([])
        expect((yield* (yield* MissionQueries).drafts({ ...target, addresseeId: ada })).items).toEqual([])
      })
    )

    it.effect(
      "a Run's second draft replaces its own unposted one, another drafter's stays, and a replayed key returns the Update",
      () =>
        Effect.gen(function* () {
          const { workspaceId, ada, ben, cy, target } = yield* workspace('Replace')
          const commands = yield* MissionCommands
          const longLived = yield* runFor(workspaceId, ben)
          const other = yield* runFor(workspaceId, cy)

          const draft = (run: typeof longLived, draftKey: string, note: string) =>
            commands.draftUpdate({ ...target, ...run, draftKey, health: 'at_risk', note, writtenFrom })

          const first = yield* draft(longLived, 'event-1', 'First.')
          const others = yield* draft(other, 'event-other', 'Other.')
          const second = yield* draft(longLived, 'event-2', 'Second.')

          const waiting = (yield* (yield* MissionQueries).drafts({ ...target, addresseeId: ada })).items
          expect(waiting.map(item => item.id).toSorted()).toEqual([others.id, second.id].toSorted())
          expect(waiting.map(item => item.id)).not.toContain(first.id)
          expect(yield* inboxOf(workspaceId, ada)).toHaveLength(2)

          expect((yield* draft(longLived, 'event-2', 'Replayed.')).id).toBe(second.id)
          expect((yield* draft(longLived, 'event-2', 'Replayed.')).note).toBe('Second.')

          yield* commands.postDraft({
            ...target,
            draftId: second.id,
            actor: human(ada),
            health: 'at_risk',
            note: 'Second.'
          })

          const replayed = yield* draft(longLived, 'event-2', 'After posting.')
          expect(replayed).toMatchObject({ id: second.id, note: 'Second.' })
          expect(replayed.postedAt).toBeDefined()
          expect(yield* inboxOf(workspaceId, ada)).toHaveLength(1)
        })
    )

    it.effect('readdresses an unposted draft to the new lead, and refuses approval by the old one', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, ben, cy, asAda, target } = yield* workspace('Readdress')
        const commands = yield* MissionCommands
        const run = yield* runFor(workspaceId, cy)

        const draft = yield* commands.draftUpdate({
          ...target,
          ...run,
          draftKey: 'k',
          health: 'on_track',
          note: 'Fine.',
          writtenFrom
        })

        yield* commands.update({ ...target, leadId: ben, actor: asAda })

        expect(
          (yield* (yield* MissionQueries).drafts({ ...target, addresseeId: ben })).items.map(item => item.id)
        ).toEqual([draft.id])
        expect(yield* inboxOf(workspaceId, ada)).toEqual([])
        expect((yield* inboxOf(workspaceId, ben)).map(item => item.subject)).toEqual([
          { kind: 'mission_update', id: draft.id }
        ])
        expect(
          yield* Effect.flip(
            commands.postDraft({ ...target, draftId: draft.id, actor: asAda, health: 'on_track', note: 'Fine.' })
          )
        ).toEqual(new DraftNotFound({ draftId: draft.id }))
      })
    )

    it.effect('a draft readdressed back to an earlier addressee lands in their Inbox again', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, ben, cy, asAda, target } = yield* workspace('Back')
        const commands = yield* MissionCommands
        const run = yield* runFor(workspaceId, cy)

        const draft = yield* commands.draftUpdate({
          ...target,
          ...run,
          draftKey: 'k',
          health: 'on_track',
          note: 'Fine.',
          writtenFrom
        })

        yield* commands.update({ ...target, leadId: ben, actor: asAda })
        yield* commands.update({ ...target, leadId: ada, actor: { type: 'human', id: ben } })

        expect((yield* inboxOf(workspaceId, ada)).map(item => item.subject)).toEqual([
          { kind: 'mission_update', id: draft.id }
        ])
        expect(yield* inboxOf(workspaceId, ben)).toEqual([])
      })
    )

    it.effect('readdresses the drafts waiting for a person who leaves the Workspace or is erased', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const { workspaceId, ada, ben, cy, asAda, target } = yield* workspace('Leave')
        const commands = yield* MissionCommands
        const queries = yield* MissionQueries

        const draft = yield* commands.draftUpdate({
          ...target,
          ...(yield* runFor(workspaceId, cy)),
          draftKey: 'k',
          health: 'on_track',
          note: 'Fine.',
          writtenFrom
        })

        yield* sql`DELETE FROM members WHERE organization_id = ${workspaceId} AND user_id = ${ada}`
        yield* commands.releaseAddressee({ userId: ada, workspaceId })

        expect((yield* queries.drafts({ ...target, addresseeId: cy })).items.map(item => item.id)).toEqual([draft.id])
        expect(yield* inboxOf(workspaceId, ada)).toEqual([])
        expect((yield* inboxOf(workspaceId, cy)).map(item => item.subject)).toEqual([
          { kind: 'mission_update', id: draft.id }
        ])

        yield* commands.update({ ...target, leadId: ben, actor: asAda })
        yield* commands.releaseAddressee({ userId: ben })

        expect((yield* queries.drafts({ ...target, addresseeId: cy })).items.map(item => item.id)).toEqual([draft.id])
        expect(yield* inboxOf(workspaceId, ben)).toEqual([])
      })
    )

    it.effect('two concurrent drafts under one key store one Update', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, cy, target } = yield* workspace('Concurrent')
        const commands = yield* MissionCommands
        const run = yield* runFor(workspaceId, cy)

        const draft = commands.draftUpdate({
          ...target,
          ...run,
          draftKey: 'same',
          health: 'on_track',
          note: 'Fine.',
          writtenFrom
        })

        const [first, second] = yield* Effect.all([draft, draft], { concurrency: 2 })

        expect(second.id).toBe(first.id)
        expect((yield* (yield* MissionQueries).drafts({ ...target, addresseeId: ada })).items).toHaveLength(1)
      })
    )

    it.effect('discards a draft nobody eligible can see any more, with a note on the drafting Run', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, ben, asAda, target } = yield* workspace('Dropped')
        const sql = yield* PgClient.PgClient
        const commands = yield* MissionCommands
        const run = yield* runFor(workspaceId, ben)

        const draft = yield* commands.draftUpdate({
          ...target,
          ...run,
          draftKey: 'k',
          health: 'on_track',
          note: 'Fine.',
          writtenFrom
        })

        yield* commands.update({ ...target, visibility: 'private', leadId: null, actor: asAda })

        expect((yield* (yield* MissionQueries).drafts({ ...target, addresseeId: ada })).items).toEqual([])
        expect(yield* inboxOf(workspaceId, ada)).toEqual([])
        expect(
          yield* sql`SELECT type, data_json->'value'->>'draftId' AS draft FROM run_events WHERE stream_id = ${run.runId}`
        ).toEqual([{ type: 'run.update_draft_discarded', draft: draft.id }])
      })
    )

    it.effect('the addressee approves as written or edited, recording drafter and approver', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, cy, target } = yield* workspace('Approve')
        const commands = yield* MissionCommands
        const queries = yield* MissionQueries
        const run = yield* runFor(workspaceId, cy)

        const draft = (draftKey: string) =>
          commands.draftUpdate({
            ...target,
            ...run,
            agent: 'PM',
            draftKey,
            health: 'off_track',
            note: 'Two Runs failed.',
            writtenFrom
          })

        const asWritten = yield* draft('one')

        const posted = yield* commands.postDraft({
          ...target,
          draftId: asWritten.id,
          actor: human(ada),
          health: 'off_track',
          note: 'Two Runs failed.'
        })

        expect(posted).toMatchObject({
          id: asWritten.id,
          health: 'off_track',
          draftedBy: { kind: 'agent', agent: 'PM', runId: run.runId },
          approvedBy: ada
        })

        const edited = yield* draft('two')
        yield* commands.postDraft({
          ...target,
          draftId: edited.id,
          actor: human(ada),
          health: 'at_risk',
          note: 'Retrying.'
        })

        expect((yield* queries.updates(target)).items[0]).toMatchObject({
          id: edited.id,
          health: 'at_risk',
          note: 'Retrying.',
          draftedBy: { kind: 'agent', agent: 'PM' },
          approvedBy: ada
        })
        expect((yield* queries.get(target)).health).toBe('at_risk')
        expect(yield* inboxOf(workspaceId, ada)).toEqual([])
      })
    )

    it.effect('a person who posts their own Update is its drafter and approver', () =>
      Effect.gen(function* () {
        const { ada, asAda, target } = yield* workspace('Own')

        const update = yield* (yield* MissionCommands).postUpdate({
          ...target,
          actor: asAda,
          health: 'on_track',
          note: 'Started.'
        })

        expect(update).toMatchObject({ draftedBy: { kind: 'person', userId: ada }, approvedBy: ada })
      })
    )

    it.effect('refuses an agent and a person who is neither addressee nor admin; an admin may discard', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, ben, dee, target } = yield* workspace('Refuse')
        const commands = yield* MissionCommands
        const run = yield* runFor(workspaceId, ben)

        const draft = yield* commands.draftUpdate({
          ...target,
          ...run,
          draftKey: 'k',
          health: 'on_track',
          note: 'Fine.',
          writtenFrom
        })

        const post = { ...target, draftId: draft.id, health: 'on_track' as const, note: 'Fine.' }

        expect(yield* Effect.flip(commands.postDraft({ ...post, actor: run.actor }))).toBeInstanceOf(PeopleOnly)
        expect(yield* Effect.flip(commands.discardDraft({ ...post, actor: run.actor }))).toBeInstanceOf(PeopleOnly)
        expect(yield* Effect.flip(commands.postDraft({ ...post, actor: human(ben) }))).toEqual(
          new DraftNotFound({ draftId: draft.id })
        )
        expect(yield* Effect.flip(commands.discardDraft({ ...post, actor: human(ben) }))).toEqual(
          new DraftNotFound({ draftId: draft.id })
        )
        expect((yield* (yield* MissionQueries).updates(target)).items).toEqual([])

        yield* commands.discardDraft({ ...post, actor: human(dee) })

        expect((yield* (yield* MissionQueries).drafts({ ...target, addresseeId: ada })).items).toEqual([])
        expect(yield* inboxOf(workspaceId, ada)).toEqual([])
      })
    )
  })
})
