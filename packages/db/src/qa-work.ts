import { seedRepositories } from './qa-delivery'
import { toDate } from '@kitman/core/time'
import {
  LabelRepository,
  MissionRepository,
  SavedViewRepository,
  TaskRelationRepository,
  TaskRepository,
  TeamRepository,
  VisionRepository
} from '@kitman/tasks/application'
import {
  defaultStateCount,
  defaultWorkflow,
  Label,
  LabelId,
  Milestone,
  MilestoneId,
  Mission,
  priorities,
  SavedView,
  SavedViewId,
  Task,
  type TaskOrigin,
  TaskRelation,
  TaskRelationId,
  TaskTypeId,
  Team,
  TeamId,
  TeamKey,
  Vision,
  WorkflowStateId
} from '@kitman/tasks/domain'
import { TasksDb } from '@kitman/tasks/infrastructure'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import {
  activeMission,
  id,
  member,
  missionId,
  owner,
  platform,
  runId,
  taskId,
  visionId,
  workspaceId
} from './qa-fixtures'
import { teams, teamMembers, taskTeams, taskTypes } from './schema'

const workflow = (key: string) =>
  defaultWorkflow(Array.from({ length: defaultStateCount }, (_, i) => WorkflowStateId.make(id(key + '/state/' + i))))

/** What a File Tasks Run records of the ticket a Task came from. */
const filedTicket = { kind: 'plan_ticket', runId: runId('file-tasks'), ticketKey: 'cut-off-results' } as const

const missionRows = [
  ['Explore caching', 'planned'],
  ['Speed up search', 'active'],
  ['Finish indexing', 'active'],
  ['Release search', 'active'],
  ['Start dashboard', 'active'],
  ['Pause imports', 'paused'],
  ['Retire reports', 'canceled'],
  ['Reopen exports', 'completed'],
  ['Study latency', 'active']
] as const

export const seedWork = (now: Date) =>
  Effect.gen(function* () {
    const db = yield* TasksDb

    for (const [name, key] of [
      ['Platform', 'PLAT'],
      ['Quiet', 'QUI'],
      ['QA Workspace', 'QA']
    ] as const) {
      const teamId = TeamId.make(id('team/' + name))
      const people = name === 'QA Workspace' ? [owner] : [owner, member]
      yield* db
        .insert(teams)
        .values({ id: teamId, name, organizationId: workspaceId, memberCount: people.length, createdAt: now })
      yield* db
        .insert(teamMembers)
        .values(people.map(userId => ({ id: id(name + '/' + userId), teamId, userId, createdAt: now })))
      yield* (yield* TeamRepository).insert(
        new Team({
          id: teamId,
          name,
          key: TeamKey.make(key),
          workspaceId,
          visibility: 'workspace',
          ...workflow(key),
          triageResponsibility: { memberIds: [], index: 0 },
          revision: 1
        })
      )
    }

    yield* seedRepositories
    const typeId = TaskTypeId.make(id('type/Feature'))
    // The Workspace trigger creates every default type with a random ID.

    for (const type of yield* db.select().from(taskTypes).where(eq(taskTypes.workspaceId, workspaceId)))
      yield* db
        .update(taskTypes)
        .set({ id: id('type/' + type.name) })
        .where(eq(taskTypes.id, type.id))

    const labels = ['Search', 'Performance'].map(
      (name, i) =>
        new Label({ id: LabelId.make(id('label/' + name)), workspaceId, name, color: i ? '#9333ea' : '#2563eb' })
    )

    for (const label of labels) yield* (yield* LabelRepository).insert(label)
    yield* (yield* SavedViewRepository).insert(
      new SavedView({
        id: SavedViewId.make(id('view/Platform priorities')),
        workspaceId,
        name: 'Platform priorities',
        scope: { kind: 'personal', userId: owner },
        query: {
          filter: { match: 'all', conditions: [] },
          grouping: 'state',
          ordering: 'priority',
          layout: 'list',
          includeTriage: false
        },
        createdBy: owner,
        createdAt: now,
        updatedAt: now
      })
    )

    const vision = new Vision({
      id: visionId,
      workspaceId,
      name: 'Faster discovery',
      ownerId: owner,
      status: 'active',
      visibility: 'workspace',
      memberIds: [],
      revision: 1,
      activatedAt: now,
      lastActivatedAt: now
    })

    const visions = yield* VisionRepository
    yield* visions.insert(vision)
    const projects = yield* MissionRepository

    const milestone = new Milestone({
      id: MilestoneId.make(id('milestone/Search preview')),
      name: 'Search preview',
      position: 0
    })

    const missions = missionRows.map(
      ([name, status]) =>
        new Mission({
          id: missionId(name),
          workspaceId,
          name,
          status,
          visibility: 'workspace',
          memberIds: [],
          revision: 1,
          milestones: [],
          ...(name === 'Speed up search'
            ? {
                description: 'Large workspaces wait several seconds for search results.',
                leadId: owner,
                targetDate: toDate(now.getTime() + 14 * 86400000)
                  .toISOString()
                  .slice(0, 10),
                milestones: [milestone]
              }
            : undefined),
          ...(name === 'Release search' || name === 'Finish indexing'
            ? {
                plannedVersion: name === 'Release search' ? '1.2.0' : '1.3.0',
                promise: 'Search results include newly indexed work.'
              }
            : undefined)
        })
    )

    for (const mission of missions) {
      yield* projects.insert(mission)
      yield* visions.link(vision, mission.id)
    }

    const creator = { type: 'human', id: owner } as const
    const states = workflow('PLAT').states
    const tasks = yield* TaskRepository

    const add = (
      number: number,
      title: string,
      stateName: string,
      project: string,
      repo?: string,
      origin: TaskOrigin = { kind: 'manual' }
    ) =>
      Effect.gen(function* () {
        const state = states.find(s => s.name === stateName)

        if (!state) return yield* Effect.die('Unknown workflow state ' + stateName)

        const createdAt = toDate(now.getTime() - 10 * 86400000)
        const madeHere = ['triage', 'backlog', 'unstarted'].includes(state.category)

        yield* tasks.insert(
          new Task({
            id: taskId(number),
            workspaceId,
            teamId: platform,
            number,
            key: 'PLAT-' + number,
            title,
            acceptanceCriteria: [],
            outOfScope: [],
            plannedPaths: [],
            typeId,
            stateId: state.id,
            stateCategory: state.category,
            categorySince: madeHere ? createdAt : now,
            priority: priorities[number % priorities.length] ?? 'none',
            creator,
            origin,
            labelIds: labels.flatMap((label, i) => (number % 3 === i ? [label.id] : [])),
            projectId: missionId(project),
            sortKey: String(number) + 'V',
            createdAt,
            updatedAt: now,
            revision: 1,
            ...(project === 'Speed up search' ? { milestoneId: milestone.id } : undefined),
            ...(repo ? { repoBindingId: id('repo/' + repo) } : undefined),
            ...(state.category === 'completed'
              ? { assigneeId: member, completedAt: now }
              : number % 2
                ? { assigneeId: owner }
                : undefined),
            ...(state.category === 'started' ? { startedAt: now } : undefined),
            ...(state.category === 'canceled' || state.category === 'duplicate' ? { canceledAt: now } : undefined)
          })
        )
      })

    yield* add(
      1000,
      'Verify that search results still show the complete title and the matching Team when a long repository name leaves little room for the Task key',
      'In Progress',
      'Speed up search'
    )
    const areas = ['titles', 'descriptions', 'comments', 'labels', 'attachments', 'priorities', 'milestones', 'owners']
    const actions = ['Index', 'Rank matches in', 'Cache', 'Highlight', 'Filter by']

    for (const [i, title] of actions.flatMap(action => areas.map(area => action + ' ' + area)).entries()) {
      yield* add(
        1001 + i,
        title,
        ['Todo', 'Backlog', 'Triage', 'In Progress', 'Ready for agents', 'In Review', 'Blocked'][i % 7] ?? 'Todo',
        i % 3 ? 'Speed up search' : 'Study latency'
      )
    }

    yield* add(1041, 'Publish the index', 'Done', 'Finish indexing', 'search')
    yield* add(1042, 'Merge the search changes', 'Done', 'Release search', 'search')
    yield* add(1043, 'Check search before release', 'Done', 'Release search', 'search')
    yield* add(1044, 'Validate imports', 'Done', 'Pause imports', 'imports')
    yield* add(1045, 'Restore CSV headers', 'Todo', 'Reopen exports')
    yield* add(1046, 'Remove old reports', 'Canceled', 'Retire reports')
    yield* add(1047, 'Index titles again', 'Duplicate', 'Speed up search')
    yield* add(
      1048,
      'Highlight every match in a search result, in its title, its description and its comments, without moving the text around it or slowing the page',
      'In Review',
      activeMission,
      'search'
    )
    yield* add(
      1049,
      'Search results are cut off at the right edge on a phone, so nobody can read the end of a title or reach the state and the priority of a Task',
      'Backlog',
      activeMission,
      'search',
      filedTicket
    )
    yield* db.update(taskTeams).set({ nextTaskNumber: 1050 }).where(eq(taskTeams.teamId, platform))

    for (const number of [1005, 1012])
      yield* (yield* TaskRelationRepository).insert(
        new TaskRelation({
          id: TaskRelationId.make(id('blocks/' + number)),
          workspaceId,
          kind: 'blocks',
          taskId: taskId(1000),
          relatedTaskId: taskId(number),
          creator,
          createdAt: now
        })
      )
    const gate = missions.find(m => m.name === 'Release search')

    if (!gate) return yield* Effect.die('Missing release Mission')
    const { revision, ...fields } = gate

    if (
      !(yield* projects.update(new Mission({ ...fields, gateTaskId: taskId(1043), revision: revision + 1 }), revision))
    )
      return yield* Effect.die('Could not set the release gate')
  })
