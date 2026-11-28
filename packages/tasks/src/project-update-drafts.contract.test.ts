import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { createId } from '@kitman/core'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import { InboxQueries, ProjectCommands, ProjectQueries, TeamCommands } from './application'
import { DraftNotFound, PeopleOnly, UserId, type Actor } from './domain'
import { TasksLive } from './infrastructure'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `project-drafts-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const member = (workspaceId: string, name: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const userId = UserId.make(`${workspaceId}-${name}`)

    yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
      VALUES (${userId}, ${name}, ${`${userId}@example.com`}, true, now(), now())`
    yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
      VALUES (${`${userId}-member`}, ${workspaceId}, ${userId}, 'member', now())`

    return userId
  })

/** A Project with one posted Update, and an agent acting for Ada that drafted the next one for her. */
const drafted = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const workspaceId = `${id}-${name}`

    yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, ${name}, ${workspaceId}, now())`

    const ada = yield* member(workspaceId, 'ada')
    const ben = yield* member(workspaceId, 'ben')
    const human: Actor = { type: 'human', id: ada }
    const agent: Actor = { type: 'agent', id: `run:${workspaceId}-run` }
    const commands = yield* ProjectCommands

    yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name, member: ada, actor: human })

    const project = yield* commands.create({ workspaceId, name: 'Launch', actor: human })
    const target = { workspaceId, projectId: project.id }
    const posted = yield* commands.postUpdate({ ...target, actor: human, health: 'on_track', note: 'Started.' })

    const draft = yield* commands.draftUpdate({
      ...target,
      actor: agent,
      ownerId: ada,
      health: 'off_track',
      note: 'Two Runs failed on the API.',
      writtenFrom: { runs: 6, taskChanges: 9, since: posted.postedAt }
    })

    return { workspaceId, ada, ben, human, agent, target, posted, draft }
  })

const inboxOf = (workspaceId: string, userId: UserId) =>
  Effect.flatMap(InboxQueries, inbox => inbox.items({ workspaceId, userId, filter: 'inbox' }))

contract('Project Update drafts on Postgres', () => {
  layer(Layer.provideMerge(TasksLive, client), { timeout: 60_000 })(it => {
    it.effect(
      "a draft leaves the Project's health and Updates as they were, and waits in its owner's Inbox alone",
      () =>
        Effect.gen(function* () {
          const { workspaceId, ada, ben, target, posted, draft } = yield* drafted('Waiting')
          const queries = yield* ProjectQueries

          expect((yield* queries.get(target)).health).toBe('on_track')
          expect((yield* queries.updates(target)).items.map(update => update.id)).toEqual([posted.id])
          expect((yield* queries.drafts({ ...target, ownerId: ada })).items.map(item => item.id)).toEqual([draft.id])
          expect((yield* queries.drafts({ ...target, ownerId: ben })).items).toEqual([])

          const items = yield* inboxOf(workspaceId, ada)

          expect(items.map(item => [item.subject, item.action, item.notifications.length])).toEqual([
            [{ kind: 'project_update', id: draft.id }, 'review', 1]
          ])
          expect(items[0]?.notifications[0]?.payload).toEqual({
            projectId: target.projectId,
            projectName: 'Launch',
            writtenFrom: { runs: 6, taskChanges: 9, since: posted.postedAt }
          })
          expect(yield* inboxOf(workspaceId, ben)).toEqual([])
        })
    )

    it.effect('posting makes the draft the latest Update and resolves its Inbox item', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, human, target, posted, draft } = yield* drafted('Posted')
        const queries = yield* ProjectQueries

        const update = yield* (yield* ProjectCommands).postDraft({
          ...target,
          draftId: draft.id,
          actor: human,
          health: 'at_risk',
          note: 'Two Runs failed on the API; retrying.'
        })

        expect(update).toMatchObject({ id: draft.id, authorId: ada, health: 'at_risk' })
        expect((yield* queries.get(target)).health).toBe('at_risk')
        expect((yield* queries.updates(target)).items.map(item => item.id)).toEqual([draft.id, posted.id])
        expect((yield* queries.drafts({ ...target, ownerId: ada })).items).toEqual([])
        expect(yield* inboxOf(workspaceId, ada)).toEqual([])
      })
    )

    it.effect("refuses the Run's agent identity acting for the owner, and leaves it a draft", () =>
      Effect.gen(function* () {
        const { workspaceId, ada, agent, target, draft } = yield* drafted('Agent')
        const commands = yield* ProjectCommands
        const queries = yield* ProjectQueries
        const post = { ...target, draftId: draft.id, actor: agent, health: 'on_track' as const, note: 'Fine.' }

        expect(yield* Effect.flip(commands.postDraft(post))).toBeInstanceOf(PeopleOnly)
        expect(yield* Effect.flip(commands.discardDraft(post))).toBeInstanceOf(PeopleOnly)
        expect((yield* queries.get(target)).health).toBe('on_track')
        expect((yield* queries.drafts({ ...target, ownerId: ada })).items.map(item => item.id)).toEqual([draft.id])
        expect(yield* inboxOf(workspaceId, ada)).toHaveLength(1)
      })
    )

    it.effect('only its owner can post or discard it, and discarding resolves its Inbox item', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, ben, target, draft } = yield* drafted('Owner')
        const commands = yield* ProjectCommands
        const queries = yield* ProjectQueries
        const byBen = { ...target, draftId: draft.id, actor: { type: 'human', id: ben } as const }

        expect(yield* Effect.flip(commands.postDraft({ ...byBen, health: 'on_track', note: 'Fine.' }))).toEqual(
          new DraftNotFound({ draftId: draft.id })
        )
        expect(yield* Effect.flip(commands.discardDraft(byBen))).toEqual(new DraftNotFound({ draftId: draft.id }))
        expect((yield* queries.updates(target)).items.map(item => item.id)).not.toContain(draft.id)

        yield* commands.discardDraft({ ...target, draftId: draft.id, actor: { type: 'human', id: ada } })

        expect((yield* queries.drafts({ ...target, ownerId: ada })).items).toEqual([])
        expect((yield* queries.get(target)).health).toBe('on_track')
        expect(yield* inboxOf(workspaceId, ada)).toEqual([])
      })
    )

    it.effect("a newer draft supersedes the owner's unposted one, leaving one in their Inbox", () =>
      Effect.gen(function* () {
        const { workspaceId, ada, agent, target, posted, draft } = yield* drafted('Supersede')
        const commands = yield* ProjectCommands
        const queries = yield* ProjectQueries

        const newer = yield* commands.draftUpdate({
          ...target,
          actor: agent,
          ownerId: ada,
          health: 'at_risk',
          note: 'The API recovered; one Run still fails.',
          writtenFrom: { runs: 8, taskChanges: 11, since: posted.postedAt }
        })

        expect((yield* queries.drafts({ ...target, ownerId: ada })).items.map(item => item.id)).toEqual([newer.id])
        expect(newer.id).not.toBe(draft.id)
        expect(yield* inboxOf(workspaceId, ada)).toHaveLength(1)
      })
    )
  })
})
