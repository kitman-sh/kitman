import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { createId } from '@kitman/core'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import {
  MissionCommands,
  LabelCommands,
  SavedViewCommands,
  SavedViewQueries,
  TaskCommands,
  TaskQueries,
  TaskTypeQueries,
  TeamCommands
} from './application'
import {
  MissionId,
  LabelId,
  MilestoneId,
  TaskTypeId,
  UserId,
  type Actor,
  type TaskCondition,
  type TaskGrouping,
  type TaskOrdering,
  type TaskQuery,
  type Team
} from './domain'
import { TaskRepository } from './application/ports'
import { TasksLive } from './infrastructure'

const admin: Actor = { type: 'system', id: 'contract-test' }

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `views-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const stateNamed = (team: Team, name: string) => {
  const state = team.states.find(candidate => candidate.name === name)

  if (state === undefined) throw new Error(`${team.key} has no ${name}`)

  return state.id
}

const query = (conditions: readonly TaskCondition[], overrides: Partial<TaskQuery> = {}): TaskQuery => ({
  filter: { match: 'all', conditions },
  grouping: 'none',
  ordering: 'manual',
  layout: 'list',
  includeTriage: false,
  ...overrides
})

/**
 * Ada and Bob in the first Team, with Alpha (Ada's, urgent, two Labels, a Repository, a Bug, planned, its Run going),
 * Beta (Bob's sub-task of Alpha, its latest Run waiting on a person), Gamma (backlog, its Run finished) and, in a
 * second Team, Delta (no Run). Gamma is reordered before Alpha.
 */
const workspace = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const workspaceId = `${id}-${name}`
    const [ada, bob] = ['ada', 'bob'].map(person => UserId.make(`${workspaceId}-${person}`))

    if (ada === undefined || bob === undefined) return yield* Effect.die('no people')

    yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, ${name}, ${workspaceId}, now())`

    for (const person of [ada, bob]) {
      yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
        VALUES (${person}, ${person}, ${`${person}@example.com`}, true, now(), now())`
      yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
        VALUES (${`${person}-member`}, ${workspaceId}, ${person}, 'member', now())`
    }

    const repoBindingId = `${workspaceId}-repository`

    yield* sql`INSERT INTO repo_bindings (id, workspace_id, provider, host, owner, name, default_target_branch) VALUES (${repoBindingId}, ${workspaceId}, 'gitlab', 'gitlab.com', 'acme', ${repoBindingId}, 'main')`

    const as = (person: UserId): Actor => ({ type: 'human', id: person })
    const teams = yield* TeamCommands
    const team = yield* teams.createFirstTeam({ workspaceId, name, member: ada, actor: as(ada) })
    const other = yield* teams.create({ workspaceId, name: `${name} Other`, creator: bob, actor: as(bob) })

    yield* teams.addMember({ workspaceId, teamId: team.id, userId: bob, actor: as(ada) })

    const labels = yield* LabelCommands
    const ui = yield* labels.create({ actor: admin, workspaceId, name: 'ui' })
    const auth = yield* labels.create({ actor: admin, workspaceId, name: 'auth' })
    const bug = (yield* (yield* TaskTypeQueries).list({ workspaceId })).items.find(type => type.name === 'Bug')

    if (bug === undefined) return yield* Effect.die('no Bug type')

    const missions = yield* MissionCommands
    const launch = yield* missions.create({ workspaceId, name: 'Launch', actor: as(ada) })

    const planned = yield* missions.addMilestone({
      workspaceId,
      projectId: launch.id,
      name: 'Beta',
      actor: as(ada)
    })

    const milestone = planned.milestones[0]

    if (milestone === undefined) return yield* Effect.die('no Milestone')

    const commands = yield* TaskCommands

    const alpha = yield* commands.create({
      workspaceId,
      teamId: team.id,
      title: 'Alpha login',
      stateId: stateNamed(team, 'In Progress'),
      priority: 'urgent',
      assigneeId: ada,
      repoBindingId,
      labelIds: [LabelId.make(ui.id), LabelId.make(auth.id)],
      typeId: TaskTypeId.make(bug.id),
      origin: { kind: 'manual' },
      actor: as(ada)
    })

    const beta = yield* commands.create({
      workspaceId,
      teamId: team.id,
      title: 'Beta export',
      stateId: stateNamed(team, 'Todo'),
      priority: 'high',
      assigneeId: bob,
      parentId: alpha.id,
      labelIds: [LabelId.make(ui.id)],
      origin: { kind: 'manual' },
      actor: as(bob)
    })

    const gamma = yield* commands.create({
      workspaceId,
      teamId: team.id,
      title: 'Gamma docs',
      stateId: stateNamed(team, 'Backlog'),
      origin: { kind: 'manual' },
      actor: as(ada)
    })

    const delta = yield* commands.create({
      workspaceId,
      teamId: other.id,
      title: 'Delta',
      stateId: stateNamed(other, 'Backlog'),
      priority: 'low',
      origin: { kind: 'manual' },
      actor: as(bob)
    })

    const change = (taskId: typeof alpha.id) => ({ workspaceId, taskId, actor: as(ada) })

    yield* commands.plan({
      ...change(alpha.id),
      projectId: MissionId.make(launch.id),
      milestoneId: MilestoneId.make(milestone.id)
    })
    yield* commands.reorder({ ...change(gamma.id), beforeTaskId: alpha.id })

    const times = [
      [alpha.id, '2026-06-01', '2026-07-01'],
      [beta.id, '2026-06-02', '2026-02-01'],
      [gamma.id, '2026-01-01', '2026-02-02'],
      [delta.id, '2026-01-02', '2026-01-03']
    ] as const

    for (const [taskId, created, updated] of times)
      yield* sql`UPDATE tasks SET created_at = ${created}::timestamp, updated_at = ${updated}::timestamp WHERE id = ${taskId}`

    const run = (taskId: string, status: string, at: string) =>
      sql`INSERT INTO runs (id, workspace_id, task_id, loop_id, status, trigger_json, state_json, resource_version, claimable, created_at)
        VALUES (${createId()}, ${workspaceId}, ${taskId}, 'implement', ${status}, '{}'::jsonb, '{}'::jsonb, 1, false, ${at}::timestamp)`

    yield* run(alpha.id, 'running', '2026-06-01')
    yield* run(beta.id, 'completed', '2026-06-01')
    yield* run(beta.id, 'blocked', '2026-06-02')
    yield* run(gamma.id, 'completed', '2026-06-01')

    const titles = (tasks: { readonly items: readonly { readonly title: string }[] }) =>
      tasks.items.map(task => task.title).toSorted()

    /** The Workspace's Tasks matching the query, by title, as Ada sees them. */
    const matching = (found: TaskQuery) =>
      Effect.map(
        Effect.flatMap(TaskQueries, queries => queries.query({ workspaceId, query: found, person: ada })),
        titles
      )

    /** The first Team's Tasks in the query's order, a page of `limit` at a time. */
    const inOrder = (found: TaskQuery, limit = 100) =>
      Effect.gen(function* () {
        const queries = yield* TaskQueries
        const seen: string[] = []
        let cursor: string | undefined

        do {
          const page = yield* queries.list({
            workspaceId,
            teamId: team.id,
            query: found,
            person: ada,
            limit,
            ...(cursor === undefined ? undefined : { cursor })
          })

          seen.push(...page.items.map(task => task.title))
          cursor = page.nextCursor
        } while (cursor !== undefined)

        return seen
      })

    return {
      workspaceId,
      ada,
      bob,
      team,
      other,
      repoBindingId,
      ui,
      auth,
      bug,
      launch,
      milestone,
      alpha,
      matching,
      inOrder,
      run,
      sql
    }
  })

const everyone = ['Alpha login', 'Beta export', 'Delta', 'Gamma docs']

contract('Filters and Saved Views through the application services on Postgres', () => {
  layer(Layer.provideMerge(TasksLive, client), { timeout: 60_000 })(it => {
    it.effect('filters on every field, negated and not', () =>
      Effect.gen(function* () {
        const found = yield* workspace('Filters')

        const cases: readonly (readonly [TaskCondition, readonly string[]])[] = [
          [{ field: 'team', op: 'in', value: [found.team.id] }, ['Alpha login', 'Beta export', 'Gamma docs']],
          [{ field: 'state', op: 'in', value: [stateNamed(found.team, 'In Progress')] }, ['Alpha login']],
          [{ field: 'stateCategory', op: 'in', value: ['backlog'] }, ['Delta', 'Gamma docs']],
          [{ field: 'assignee', op: 'in', value: ['me'] }, ['Alpha login']],
          [{ field: 'assignee', op: 'in', value: ['none'] }, ['Delta', 'Gamma docs']],
          [{ field: 'assignee', op: 'in', value: [found.bob] }, ['Beta export']],
          [{ field: 'creator', op: 'in', value: ['me'] }, ['Alpha login', 'Gamma docs']],
          [{ field: 'creator', op: 'in', value: [found.bob] }, ['Beta export', 'Delta']],
          [{ field: 'priority', op: 'in', value: ['urgent', 'high'] }, ['Alpha login', 'Beta export']],
          [{ field: 'labels', op: 'any', value: [LabelId.make(found.ui.id)] }, ['Alpha login', 'Beta export']],
          [
            { field: 'labels', op: 'all', value: [LabelId.make(found.ui.id), LabelId.make(found.auth.id)] },
            ['Alpha login']
          ],
          [{ field: 'labels', op: 'none', value: [LabelId.make(found.ui.id)] }, ['Delta', 'Gamma docs']],
          [{ field: 'repository', op: 'in', value: [found.repoBindingId] }, ['Alpha login']],
          [{ field: 'repository', op: 'in', value: ['none'] }, ['Beta export', 'Delta', 'Gamma docs']],
          [{ field: 'project', op: 'in', value: [MissionId.make(found.launch.id)] }, ['Alpha login']],
          [{ field: 'milestone', op: 'in', value: [MilestoneId.make(found.milestone.id)] }, ['Alpha login']],
          [{ field: 'milestone', op: 'in', value: ['none'] }, ['Beta export', 'Delta', 'Gamma docs']],
          [{ field: 'parent', op: 'any' }, ['Beta export']],
          [{ field: 'parent', op: 'none' }, ['Alpha login', 'Delta', 'Gamma docs']],
          [{ field: 'parent', op: 'is', value: found.alpha.id }, ['Beta export']],
          [{ field: 'type', op: 'in', value: [TaskTypeId.make(found.bug.id)] }, ['Alpha login']],
          [{ field: 'text', op: 'contains', value: 'LOGIN' }, ['Alpha login']],
          [{ field: 'text', op: 'contains', value: `${found.other.key}-` }, ['Delta']],
          [
            { field: 'created', op: 'between', value: { from: '2026-03-01T00:00:00.000Z' } },
            ['Alpha login', 'Beta export']
          ],
          [
            {
              field: 'updated',
              op: 'between',
              value: { from: '2026-02-01T12:00:00.000Z', to: '2026-07-01T00:00:00.000Z' }
            },
            ['Alpha login', 'Gamma docs']
          ],
          [{ field: 'run', op: 'is', value: 'active' }, ['Alpha login', 'Beta export']],
          [{ field: 'run', op: 'is', value: 'needs_person' }, ['Beta export']],
          [{ field: 'run', op: 'is', value: 'none' }, ['Delta']]
        ]

        for (const [condition, expected] of cases) {
          expect([condition, yield* found.matching(query([condition]))]).toEqual([condition, expected])

          expect([condition, yield* found.matching(query([{ ...condition, negate: true }]))]).toEqual([
            condition,
            everyone.filter(title => !expected.includes(title))
          ])
        }
      })
    )

    it.effect('matches all or any of the conditions, and Triage only when asked', () =>
      Effect.gen(function* () {
        const found = yield* workspace('Match')

        const urgentMine: readonly TaskCondition[] = [
          { field: 'priority', op: 'in', value: ['urgent', 'high'] },
          { field: 'assignee', op: 'in', value: ['me'] }
        ]

        const bobsOrInRepository: readonly TaskCondition[] = [
          { field: 'assignee', op: 'in', value: [found.bob] },
          { field: 'repository', op: 'in', value: [found.repoBindingId] }
        ]

        expect(yield* found.matching(query(urgentMine))).toEqual(['Alpha login'])
        expect(yield* found.matching(query(urgentMine, { filter: { match: 'any', conditions: urgentMine } }))).toEqual([
          'Alpha login',
          'Beta export'
        ])
        expect(
          yield* found.matching(query(bobsOrInRepository, { filter: { match: 'any', conditions: bobsOrInRepository } }))
        ).toEqual(['Alpha login', 'Beta export'])
        expect(yield* found.matching(query(bobsOrInRepository))).toEqual([])

        yield* (yield* TaskCommands).create({
          workspaceId: found.workspaceId,
          teamId: found.other.id,
          title: 'Waiting',
          origin: { kind: 'event', eventId: 'event-1' },
          actor: { type: 'agent', id: 'agent-1' }
        })

        expect(yield* found.matching(query([]))).toEqual(everyone)
        expect(yield* found.matching(query([], { includeTriage: true }))).toEqual([...everyone, 'Waiting'].toSorted())
      })
    )

    it.effect('groups and orders the rows, the same page by page', () =>
      Effect.gen(function* () {
        const found = yield* workspace('Order')

        const grouped: Record<TaskGrouping, readonly string[]> = {
          none: ['Gamma docs', 'Alpha login', 'Beta export'],
          state: ['Gamma docs', 'Beta export', 'Alpha login'],
          type: ['Gamma docs', 'Beta export', 'Alpha login'],
          assignee: ['Alpha login', 'Beta export', 'Gamma docs'],
          priority: ['Alpha login', 'Beta export', 'Gamma docs'],
          repository: ['Alpha login', 'Gamma docs', 'Beta export'],
          project: ['Alpha login', 'Gamma docs', 'Beta export'],
          milestone: ['Alpha login', 'Gamma docs', 'Beta export'],
          // None has a merged change, so all are in the last group, in manual order.
          delivery: ['Gamma docs', 'Alpha login', 'Beta export']
        }

        const ordered: Record<TaskOrdering, readonly string[]> = {
          manual: ['Gamma docs', 'Alpha login', 'Beta export'],
          priority: ['Alpha login', 'Beta export', 'Gamma docs'],
          created: ['Beta export', 'Alpha login', 'Gamma docs'],
          updated: ['Alpha login', 'Gamma docs', 'Beta export'],
          key: ['Alpha login', 'Beta export', 'Gamma docs']
        }

        for (const [grouping, expected] of Object.entries(grouped))
          // SAFETY: `grouped` is keyed by groupings.
          expect([grouping, yield* found.inOrder(query([], { grouping: grouping as TaskGrouping }))]).toEqual([
            grouping,
            expected
          ])

        for (const [ordering, expected] of Object.entries(ordered))
          // SAFETY: `ordered` is keyed by orderings.
          expect([ordering, yield* found.inOrder(query([], { ordering: ordering as TaskOrdering }))]).toEqual([
            ordering,
            expected
          ])

        // SAFETY: `grouped` and `ordered` are keyed by groupings and orderings.
        for (const grouping of Object.keys(grouped) as TaskGrouping[])
          // SAFETY: as above.
          for (const ordering of Object.keys(ordered) as TaskOrdering[]) {
            const each = query([], { grouping, ordering })

            expect([grouping, ordering, yield* found.inOrder(each, 1)]).toEqual([
              grouping,
              ordering,
              yield* found.inOrder(each)
            ])
          }
      })
    )

    it.effect('lays a Team out as a board, one column per state in category order', () =>
      Effect.gen(function* () {
        const found = yield* workspace('Columns')

        const board = yield* (yield* TaskQueries).board({
          workspaceId: found.workspaceId,
          teamId: found.team.id,
          query: query([]),
          person: found.ada
        })

        expect(board.columns.map(column => column.state.category)).toEqual([
          'backlog',
          'unstarted',
          'unstarted',
          'started',
          'started',
          'started',
          'completed',
          'canceled',
          'duplicate'
        ])
        expect(board.columns.flatMap(column => column.items.map(task => [column.state.name, task.title]))).toEqual([
          ['Backlog', 'Gamma docs'],
          ['Todo', 'Beta export'],
          ['In Progress', 'Alpha login']
        ])

        const active = yield* (yield* TaskQueries).board({
          workspaceId: found.workspaceId,
          teamId: found.team.id,
          query: query([{ field: 'stateCategory', op: 'in', value: ['unstarted', 'started'] }]),
          person: found.ada
        })

        expect(active.columns.map(column => column.state.category)).toEqual([
          'unstarted',
          'unstarted',
          'started',
          'started',
          'started'
        ])

        const todo = stateNamed(found.team, 'Todo')

        yield* (yield* TaskCommands).create({
          workspaceId: found.workspaceId,
          teamId: found.team.id,
          title: 'Zeta todo',
          stateId: todo,
          origin: { kind: 'manual' },
          actor: { type: 'human', id: found.ada }
        })

        const column = (cursor?: string) =>
          Effect.flatMap(TaskQueries, queries =>
            queries.list({
              workspaceId: found.workspaceId,
              teamId: found.team.id,
              query: query([]),
              person: found.ada,
              stateId: todo,
              limit: 1,
              ...(cursor === undefined ? undefined : { cursor })
            })
          )

        const first = yield* column()
        const second = yield* column(first.nextCursor)

        expect([...first.items, ...second.items].map(task => task.title)).toEqual(['Beta export', 'Zeta todo'])

        // The board reads every column in one statement; its pages must continue the way a column's own paging does.
        const columns = yield* (yield* TaskRepository).columns({
          workspaceId: found.workspaceId,
          teamId: found.team.id,
          stateIds: [todo, stateNamed(found.team, 'In Progress')],
          query: query([]),
          person: found.ada,
          limit: 1
        })

        expect(
          Object.fromEntries(
            [...columns].map(([stateId, page]) => [stateId, [page.items.map(task => task.title), page.nextCursor]])
          )
        ).toEqual({
          [todo]: [['Beta export'], first.nextCursor],
          [stateNamed(found.team, 'In Progress')]: [['Alpha login'], undefined]
        })
      })
    )

    it.effect('keeps a personal view to its owner, and shares Team and Workspace views', () =>
      Effect.gen(function* () {
        const found = yield* workspace('Scopes')
        const commands = yield* SavedViewCommands
        const views = yield* SavedViewQueries
        const ref = { workspaceId: found.workspaceId }
        const active = query([{ field: 'run', op: 'is', value: 'active' }])

        const mine = yield* commands.create({
          ...ref,
          person: found.ada,
          name: 'Mine',
          scope: 'personal',
          query: active
        })

        const ours = yield* commands.create({
          ...ref,
          person: found.ada,
          name: 'Ours',
          scope: 'team',
          teamId: found.team.id,
          query: active
        })

        const everyones = yield* commands.create({
          ...ref,
          person: found.ada,
          name: 'Everyone’s',
          scope: 'workspace',
          query: active
        })

        const names = (person: UserId) =>
          Effect.map(views.list({ ...ref, person }), list => list.items.map(view => view.name))

        expect(yield* names(found.ada)).toEqual(['Everyone’s', 'Mine', 'Ours'])
        expect(yield* names(found.bob)).toEqual(['Everyone’s', 'Ours'])
        expect(mine.scope).toEqual({ kind: 'personal', userId: found.ada })
        expect(ours.scope).toEqual({ kind: 'team', teamId: found.team.id })

        const asBob = (viewId: typeof mine.id) => ({ ...ref, viewId, person: found.bob })

        expect(yield* Effect.flip(views.get(asBob(mine.id)))).toMatchObject({ _tag: 'SavedViewNotFound' })
        expect(yield* Effect.flip(commands.update({ ...asBob(mine.id), name: 'Taken' }))).toMatchObject({
          _tag: 'SavedViewNotFound'
        })
        expect(yield* Effect.flip(commands.delete(asBob(mine.id)))).toMatchObject({ _tag: 'SavedViewNotFound' })
        expect((yield* commands.update({ ...asBob(ours.id), name: 'Ours, renamed' })).name).toBe('Ours, renamed')

        yield* commands.delete(asBob(everyones.id))

        expect(yield* names(found.bob)).toEqual(['Ours, renamed'])
        expect(
          yield* Effect.flip(commands.create({ ...ref, person: found.ada, name: 'X', scope: 'team', query: active }))
        ).toMatchObject({ _tag: 'TeamNotFound' })
      })
    )

    it.effect("keeps each person's stars to that person", () =>
      Effect.gen(function* () {
        const found = yield* workspace('Stars')
        const commands = yield* SavedViewCommands
        const views = yield* SavedViewQueries
        const ref = { workspaceId: found.workspaceId }
        const active = query([{ field: 'run', op: 'is', value: 'active' }])

        const create = (name: string, scope: 'personal' | 'workspace') =>
          commands.create({ ...ref, person: found.ada, name, scope, query: active })

        const first = yield* create('First', 'workspace')
        const second = yield* create('Second', 'workspace')
        const mine = yield* create('Mine', 'personal')

        const star = (person: UserId, viewId: typeof first.id, starred: boolean) =>
          commands.star({ ...ref, person, viewId, starred })

        const starred = (person: UserId) =>
          Effect.map(views.list({ ...ref, person }), list =>
            list.items.flatMap(view => (view.starredAt === undefined ? [] : [view.name]))
          )

        yield* star(found.ada, second.id, true)
        yield* star(found.ada, first.id, true)
        yield* star(found.bob, second.id, true)

        expect(yield* starred(found.ada)).toEqual(['First', 'Second'])
        expect(yield* starred(found.bob)).toEqual(['Second'])

        const starredAt = (yield* views.get({ ...ref, viewId: second.id, person: found.ada })).starredAt

        expect((yield* star(found.ada, second.id, true)).starredAt).toBe(starredAt)
        expect((yield* views.get({ ...ref, viewId: first.id, person: found.bob })).starredAt).toBeUndefined()

        expect((yield* star(found.ada, second.id, false)).starredAt).toBeUndefined()
        expect(yield* starred(found.ada)).toEqual(['First'])
        expect(yield* starred(found.bob)).toEqual(['Second'])

        expect(yield* Effect.flip(star(found.bob, mine.id, true))).toMatchObject({ _tag: 'SavedViewNotFound' })

        yield* commands.delete({ ...ref, viewId: first.id, person: found.bob })

        expect(yield* starred(found.ada)).toEqual([])
      })
    )

    it.effect('a view on "has an active Run" returns a Task while its Run is running', () =>
      Effect.gen(function* () {
        const found = yield* workspace('Running')
        const ref = { workspaceId: found.workspaceId }

        const view = yield* (yield* SavedViewCommands).create({
          ...ref,
          person: found.ada,
          name: 'Moving',
          scope: 'workspace',
          query: query([
            { field: 'run', op: 'is', value: 'active' },
            { field: 'team', op: 'in', value: [found.team.id] }
          ])
        })

        const moving = Effect.map(
          Effect.flatMap(SavedViewQueries, views => views.run({ ...ref, viewId: view.id, person: found.bob })),
          page => page.items.map(task => task.title).toSorted()
        )

        expect(yield* moving).toEqual(['Alpha login', 'Beta export'])

        yield* found.sql`UPDATE runs SET status = 'completed' WHERE task_id = ${found.alpha.id}`

        expect(yield* moving).toEqual(['Beta export'])

        const edited = yield* (yield* SavedViewQueries).run({
          ...ref,
          viewId: view.id,
          person: found.bob,
          query: query([{ field: 'team', op: 'in', value: [found.team.id] }])
        })

        expect(edited.items.map(task => task.title).toSorted()).toEqual(['Alpha login', 'Beta export', 'Gamma docs'])
      })
    )
  })
})
