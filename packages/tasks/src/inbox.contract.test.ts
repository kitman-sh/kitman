import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { createId } from '@kitman/core'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Clock from 'effect/Clock'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import { TestClock } from 'effect/testing'
import { InboxCommands, InboxQueries, Notifications, TaskCommands, TeamCommands } from './application'
import { UserId, type Actor, type InboxFilter, type Task } from './domain'
import { TasksLive } from './infrastructure'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `inbox-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

/** A Workspace with Ada, Bob and Cy in it, and a Team all three joined. */
const workspace = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const workspaceId = `${id}-${name}`
    const ada = UserId.make(`${workspaceId}-ada`)
    const bob = UserId.make(`${workspaceId}-bob`)
    const cy = UserId.make(`${workspaceId}-cy`)

    yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, ${name}, ${workspaceId}, now())`

    for (const userId of [ada, bob, cy]) {
      yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
        VALUES (${userId}, ${userId}, ${`${userId}@example.com`}, true, now(), now())`
      yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
        VALUES (${`${userId}-member`}, ${workspaceId}, ${userId}, 'member', now())`
    }

    const as = (userId: UserId): Actor => ({ type: 'human', id: userId })

    const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name, member: ada, actor: as(ada) })

    const create = (fields: { readonly title: string; readonly assigneeId?: UserId; readonly description?: string }) =>
      Effect.flatMap(TaskCommands, commands =>
        commands.create({ workspaceId, teamId: team.id, origin: { kind: 'manual' }, actor: as(ada), ...fields })
      )

    const items = (userId: UserId, filter: InboxFilter = 'inbox') =>
      Effect.flatMap(InboxQueries, queries => queries.items({ workspaceId, userId, filter }))

    /** Each item as its subject and the kinds of its Notifications, newest first. */
    const inbox = (userId: UserId, filter: InboxFilter = 'inbox') =>
      Effect.map(items(userId, filter), found =>
        found.map(item => [item.subject.id, item.notifications.map(notification => notification.kind)])
      )

    /** Comments as the thread does: the entry, then its Notifications in the same transaction. */
    const comment = (task: Task, by: UserId, content: string) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const commentId = createId()

          yield* sql`INSERT INTO task_thread_entries (id, workspace_id, task_id, kind, content, actor_type, actor_id)
            VALUES (${commentId}, ${workspaceId}, ${task.id}, 'note', ${content}, 'human', ${by})`
          const current = yield* (yield* TaskCommands).unsnooze({ workspaceId, taskId: task.id, actor: as(by) })

          yield* (yield* Notifications).commented({ task: current, commentId, content, actor: as(by) })
        })
      )

    return { workspaceId, ada, bob, cy, as, team, create, comment, items, inbox }
  })

const subjectOf = (task: Task) => [{ kind: 'task' as const, id: task.id }]

contract('The Inbox through the application services on Postgres', () => {
  layer(Layer.provideMerge(TasksLive, client), { timeout: 60_000 })(it => {
    it.effect("shows proposed Memory about a Mission only to the Mission's current reviewers", () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const { workspaceId, ada, bob, cy, as, inbox } = yield* workspace('Memory review')
        const missionId = `${workspaceId}-mission`
        const memoryId = `${workspaceId}-memory`

        yield* sql`INSERT INTO missions (id, workspace_id, name, lead_id, status) VALUES (${missionId}, ${workspaceId}, 'Launch', ${bob}, 'active')`
        yield* sql`INSERT INTO memories (id, workspace_id, scope_type, scope_id, content, status, created_by_actor_type, created_by_actor_id)
          VALUES (${memoryId}, ${workspaceId}, 'mission', ${missionId}, 'Ship behind a flag.', 'proposed', 'human', ${ada})`

        yield* (yield* Notifications).notify({
          workspaceId,
          subject: { kind: 'memory', id: memoryId },
          kind: 'memory_proposed',
          deciders: [bob, cy],
          cause: 'proposed',
          payload: { proposalTitle: 'Launch' },
          actor: as(ada)
        })

        expect(yield* inbox(bob)).toEqual([[memoryId, ['memory_proposed']]])
        expect(yield* inbox(cy)).toEqual([])

        yield* sql`UPDATE missions SET lead_id = ${cy} WHERE id = ${missionId}`

        expect(yield* inbox(bob)).toEqual([])
        expect(yield* inbox(cy)).toEqual([[memoryId, ['memory_proposed']]])
      })
    )

    it.effect('tells the assignee, but not someone who assigns a Task to themselves', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, bob, as, create, inbox } = yield* workspace('Assigned')
        const commands = yield* TaskCommands

        const handed = yield* create({ title: 'Handed over', assigneeId: bob })
        const own = yield* create({ title: 'Mine', assigneeId: ada })
        const later = yield* create({ title: 'Later' })

        yield* TestClock.adjust(Duration.minutes(1))
        yield* commands.assign({ workspaceId, taskId: later.id, assigneeId: bob, actor: as(ada) })

        expect(yield* inbox(bob)).toEqual([
          [later.id, ['assigned']],
          [handed.id, ['assigned']]
        ])
        expect((yield* inbox(ada)).map(([subject]) => subject)).not.toContain(own.id)
      })
    )

    it.effect('writes a Notification in the transaction of its cause, so a change that rolls back tells nobody', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const { workspaceId, bob, as, ada, create, inbox } = yield* workspace('Rollback')
        const task = yield* create({ title: 'Undone' })

        yield* sql
          .withTransaction(
            Effect.andThen(
              Effect.flatMap(TaskCommands, commands =>
                commands.assign({ workspaceId, taskId: task.id, assigneeId: bob, actor: as(ada) })
              ),
              Effect.fail('rolled back')
            )
          )
          .pipe(Effect.ignore)

        expect(yield* inbox(bob)).toEqual([])
      })
    )

    it.effect('tells the Task’s subscribers of a state change, and its new mentions only', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, bob, cy, as, team, create, inbox } = yield* workspace('Subscribers')
        const commands = yield* TaskCommands

        const task = yield* create({
          title: 'Watched',
          assigneeId: bob,
          description: `Ask [@ id="${cy}" label="Cy"]`
        })

        const done = team.states.find(state => state.category === 'completed')

        if (done === undefined) return yield* Effect.die('the Team has no completed state')

        yield* TestClock.adjust(Duration.minutes(1))
        yield* commands.changeState({ workspaceId, taskId: task.id, stateId: done.id, actor: as(bob) })
        yield* TestClock.adjust(Duration.minutes(1))
        yield* commands.edit({
          workspaceId,
          taskId: task.id,
          description: `Ask [@ id="${cy}" label="Cy"] and [@ id="${bob}" label="Bob"]`,
          expectedRevision: task.revision + 1,
          actor: as(ada)
        })

        expect(yield* inbox(ada)).toEqual([[task.id, ['state_changed']]])
        expect(yield* inbox(cy)).toEqual([[task.id, ['state_changed', 'mentioned']]])
        expect(yield* inbox(bob)).toEqual([[task.id, ['mentioned', 'assigned']]])

        const [changed] = yield* Effect.map(
          Effect.flatMap(InboxQueries, queries => queries.items({ workspaceId, userId: ada, filter: 'inbox' })),
          found => found.flatMap(item => item.notifications)
        )

        expect(changed?.payload).toMatchObject({
          taskKey: task.key,
          taskTitle: 'Watched',
          state: done.name,
          stateCategory: 'completed'
        })
        expect(changed?.actorId).toBe(bob)
      })
    )

    it.effect('tells subscribers of a comment, and adds the commenter to them', () =>
      Effect.gen(function* () {
        const { ada, bob, cy, create, comment, inbox } = yield* workspace('Comments')
        const task = yield* create({ title: 'Discussed' })

        yield* TestClock.adjust(Duration.minutes(1))
        yield* comment(task, bob, `Over to [@ id="${cy}" label="Cy"]`)
        yield* TestClock.adjust(Duration.minutes(1))
        yield* comment(task, ada, 'Thanks')

        expect(yield* inbox(ada)).toEqual([[task.id, ['commented']]])
        expect(yield* inbox(bob)).toEqual([[task.id, ['commented']]])
        expect(yield* inbox(cy)).toEqual([[task.id, ['commented', 'mentioned']]])
      })
    )

    it.effect('stops comments and state changes once the person unsubscribed', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, bob, as, team, create, comment, inbox } = yield* workspace('Unsubscribed')
        const task = yield* create({ title: 'Too noisy', assigneeId: bob })

        yield* (yield* InboxCommands).unsubscribe({ workspaceId, userId: bob, taskIds: [task.id] })
        yield* (yield* InboxCommands).markDone({ workspaceId, userId: bob, subjects: subjectOf(task) })
        yield* comment(task, ada, 'Any news?')

        const started = team.states.find(state => state.category === 'started')

        if (started === undefined) return yield* Effect.die('the Team has no started state')

        yield* (yield* TaskCommands).changeState({ workspaceId, taskId: task.id, stateId: started.id, actor: as(ada) })

        expect(yield* inbox(bob)).toEqual([])
      })
    )

    it.effect('keeps a done item under Done until a new Notification reopens it', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, bob, create, comment, inbox } = yield* workspace('Done')
        const task = yield* create({ title: 'Handled', assigneeId: bob })

        yield* (yield* InboxCommands).markDone({ workspaceId, userId: bob, subjects: subjectOf(task) })

        expect(yield* inbox(bob)).toEqual([])
        expect(yield* inbox(bob, 'done')).toEqual([[task.id, ['assigned']]])

        yield* TestClock.adjust(Duration.minutes(1))
        yield* comment(task, ada, 'One more thing')

        expect(yield* inbox(bob)).toEqual([[task.id, ['commented', 'assigned']]])
        expect(yield* inbox(bob, 'done')).toEqual([])
      })
    )

    it.effect('puts an item marked done back in the Inbox when done is undone', () =>
      Effect.gen(function* () {
        const { workspaceId, bob, create, inbox } = yield* workspace('Undone')
        const task = yield* create({ title: 'Too soon', assigneeId: bob })
        const commands = yield* InboxCommands

        yield* commands.markDone({ workspaceId, userId: bob, subjects: subjectOf(task) })
        yield* commands.markUndone({ workspaceId, userId: bob, subjects: subjectOf(task) })

        expect(yield* inbox(bob)).toEqual([[task.id, ['assigned']]])
        expect(yield* inbox(bob, 'done')).toEqual([])
      })
    )

    it.effect('hides a snoozed item until its time, and counts only what the Inbox shows', () =>
      Effect.gen(function* () {
        const { workspaceId, bob, create, inbox } = yield* workspace('Snoozed')
        const queries = yield* InboxQueries
        const commands = yield* InboxCommands
        const later = yield* create({ title: 'Later', assigneeId: bob })
        const now = yield* create({ title: 'Now', assigneeId: bob })

        yield* commands.markRead({ workspaceId, userId: bob, subjects: subjectOf(now) })
        yield* commands.snooze({
          workspaceId,
          userId: bob,
          subjects: subjectOf(later),
          until: new Date((yield* Clock.currentTimeMillis) + Duration.toMillis(Duration.hours(1)))
        })

        expect(yield* inbox(bob)).toEqual([[now.id, ['assigned']]])
        expect(yield* inbox(bob, 'snoozed')).toEqual([[later.id, ['assigned']]])
        expect(yield* queries.counts({ workspaceId, userId: bob })).toEqual({ items: 1, unread: 0 })

        yield* TestClock.adjust(Duration.hours(2))

        expect(new Set((yield* inbox(bob)).map(([subject]) => subject))).toEqual(new Set([now.id, later.id]))
        expect(yield* queries.counts({ workspaceId, userId: bob })).toEqual({ items: 2, unread: 1 })

        yield* commands.markUnread({ workspaceId, userId: bob, subjects: subjectOf(now) })

        expect(yield* queries.counts({ workspaceId, userId: bob })).toEqual({ items: 2, unread: 2 })
      })
    )

    it.effect('shows an older open item however many newer ones are done', () =>
      Effect.gen(function* () {
        const { workspaceId, bob, create, inbox } = yield* workspace('Buried')
        const sql = yield* PgClient.PgClient
        const waiting = yield* create({ title: 'Still waiting', assigneeId: bob })

        yield* sql`INSERT INTO notifications
            (id, recipient_user_id, workspace_id, kind, subject_kind, subject_id, cause, payload_json, created_at, done_at)
          SELECT ${`${workspaceId}-done-`} || n, ${bob}, ${workspaceId}, 'commented', 'task', ${`${workspaceId}-other-`} || n,
            'comment:' || n, '{}'::jsonb, now() + n * interval '1 second', now() + n * interval '1 second'
          FROM generate_series(1, 501) AS n`

        expect(yield* inbox(bob)).toEqual([[waiting.id, ['assigned']]])
        expect((yield* inbox(bob, 'done')).length).toBe(500)
        expect(yield* (yield* InboxQueries).counts({ workspaceId, userId: bob })).toEqual({ items: 1, unread: 1 })
      })
    )
  })
})
