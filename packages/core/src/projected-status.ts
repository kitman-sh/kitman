import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'
import { RunDisplayStates } from './run-display-state'
import type { TaskStateCategories } from './task'

/** The status roles of apps/web/DESIGN.md, which decide how a status looks. */
export const StatusRoles = ['live', 'attention', 'warning', 'error', 'success', 'stopped'] as const

export type StatusRole = (typeof StatusRoles)[number]

type TaskKind = (typeof TaskStateCategories)[number] | 'needs-you'

export const ProjectedStatusKinds = {
  runner: ['online', 'slowed', 'needs-attention', 'offline'],
  run: RunDisplayStates,
  // Importing `TaskStateCategories` here would make a cycle through runner.ts; the test holds the two equal.
  task: [
    'triage',
    'backlog',
    'unstarted',
    'started',
    'completed',
    'canceled',
    'duplicate',
    'needs-you'
  ] satisfies readonly TaskKind[],
  mission: [
    'planned',
    'on-track',
    'at-risk',
    'off-track',
    'no-update',
    'ready-to-complete',
    'empty',
    'paused',
    'canceled',
    'completed'
  ],
  release: ['latest', 'superseded', 'deploy-failed'],
  repository: ['never-released', 'up-to-date', 'changes-waiting']
} as const

export type ProjectedStatusEntity = keyof typeof ProjectedStatusKinds

export type ProjectedStatusKind<Entity extends ProjectedStatusEntity> = (typeof ProjectedStatusKinds)[Entity][number]

export const projectedStatusRoles = {
  runner: { online: 'success', slowed: 'warning', 'needs-attention': 'attention', offline: 'stopped' },
  run: {
    queued: 'stopped',
    running: 'live',
    paused: 'stopped',
    needs_you: 'attention',
    blocked: 'warning',
    failed: 'error',
    stopped: 'stopped',
    succeeded: 'success',
    partial: 'warning'
  },
  task: {
    triage: 'stopped',
    backlog: 'stopped',
    unstarted: 'stopped',
    started: 'live',
    completed: 'success',
    canceled: 'stopped',
    duplicate: 'stopped',
    'needs-you': 'attention'
  },
  mission: {
    planned: 'stopped',
    'on-track': 'live',
    'at-risk': 'warning',
    'off-track': 'error',
    'no-update': 'stopped',
    'ready-to-complete': 'success',
    empty: 'stopped',
    paused: 'stopped',
    canceled: 'stopped',
    completed: 'success'
  },
  release: { latest: 'success', superseded: 'stopped', 'deploy-failed': 'error' },
  repository: { 'never-released': 'stopped', 'up-to-date': 'success', 'changes-waiting': 'warning' }
} as const satisfies {
  readonly [Entity in ProjectedStatusEntity]: Readonly<Record<ProjectedStatusKind<Entity>, StatusRole>>
}

/** The one thing a person can do about a status; a client picks its control by `kind`. */
export const ProjectedStatusAction = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('see-load') }),
  Schema.Struct({ kind: Schema.Literal('open-runner') }),
  Schema.Struct({ kind: Schema.Literal('resume') }),
  Schema.Struct({ kind: Schema.Literal('answer') }),
  Schema.Struct({ kind: Schema.Literal('retry') }),
  Schema.Struct({ kind: Schema.Literal('complete'), missionId: Id }),
  Schema.Struct({
    kind: Schema.Literal('release-now'),
    repoBindingId: Id,
    missions: Schema.Array(Schema.Struct({ id: Id, name: Schema.String }))
  })
])

export type ProjectedStatusAction = (typeof ProjectedStatusAction)['Type']

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

const Percent = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 }))

const StatusText = Schema.String.check(Schema.isMinLength(1))

const statusOf = <const Entity extends ProjectedStatusEntity, const Facts extends Schema.Struct.Fields>(
  entity: Entity,
  facts: Facts
) =>
  Schema.Struct({
    entity: Schema.Literal(entity),
    kind: Schema.Literals(ProjectedStatusKinds[entity]),
    role: Schema.Literals(StatusRoles),
    word: StatusText,
    reason: Schema.optionalKey(StatusText),
    /** When the entity entered `kind`; null when Kitman does not know. */
    since: Schema.NullOr(Timestamp),
    action: Schema.optionalKey(ProjectedStatusAction),
    /** What `word` and `reason` say, for a client that needs the values. */
    facts: Schema.Struct(facts)
  })

export const RunnerProjectedStatus = statusOf('runner', {
  openProblems: Count,
  /** The host load `reason` names while the Runner is slowed. */
  otherProcessesCpuPercent: Schema.optionalKey(Percent),
  availableMemoryPercent: Schema.optionalKey(Percent)
})

const AtLeastOne = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

/** The other Runs of one Loop ahead of a queued Run; a list of them starts with the Loop first ahead. */
export const RunsAhead = Schema.Struct({
  loop: Schema.Struct({ id: Schema.String, title: Schema.String }),
  runs: AtLeastOne
})

export type RunsAhead = (typeof RunsAhead)['Type']

/** A Runner may first claim work the reader cannot see, which a queued Run's place leaves out. */
export const UnseenWork = Schema.Literal(true)

export const RunProjectedStatus = statusOf('run', {
  retries: Count,
  queuePlace: Schema.optionalKey(AtLeastOne),
  ahead: Schema.optionalKey(Schema.Array(RunsAhead)),
  unseenWork: Schema.optionalKey(UnseenWork),
  /** What a partial Run left open: unsettled items, and Steps, checks and Child Runs that failed. */
  missing: Schema.optionalKey(AtLeastOne)
})

export const TaskProjectedStatus = statusOf('task', { openQuestions: Count })

export const MissionProjectedStatus = statusOf('mission', {
  tasksDone: Count,
  tasksTotal: Count,
  /** The completed Tasks whose merged changes no full Release holds. */
  waitingForRelease: Schema.optionalKey(AtLeastOne)
})

export const ReleaseProjectedStatus = statusOf('release', { failedDeploys: Count })

export const RepositoryProjectedStatus = statusOf('repository', { changesWaiting: Count })

/** The one status Kitman computes on the server for an entity (ADR-0144); `entity` tells its kinds and facts apart. */
export const ProjectedStatus = Schema.Union([
  RunnerProjectedStatus,
  RunProjectedStatus,
  TaskProjectedStatus,
  MissionProjectedStatus,
  ReleaseProjectedStatus,
  RepositoryProjectedStatus
])

export type ProjectedStatus = (typeof ProjectedStatus)['Type']

export type RunnerProjectedStatus = (typeof RunnerProjectedStatus)['Type']

export type RunProjectedStatus = (typeof RunProjectedStatus)['Type']

export type TaskProjectedStatus = (typeof TaskProjectedStatus)['Type']

export type MissionProjectedStatus = (typeof MissionProjectedStatus)['Type']

export type ReleaseProjectedStatus = (typeof ReleaseProjectedStatus)['Type']

export type RepositoryProjectedStatus = (typeof RepositoryProjectedStatus)['Type']
