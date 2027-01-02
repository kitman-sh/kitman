import type { Task } from '@kitman/core'
import { shownTaskStatus } from '@kitman/core/task-status.test-support'
import { toDate } from '@kitman/core/time'
import type { tasks } from '@kitman/db'

/** A Backlog Task row in Team `team-1`, keyed KIT-1. */
export const taskRowFixture = (overrides: Partial<typeof tasks.$inferSelect> = {}): typeof tasks.$inferSelect => ({
  id: 'task-1',
  workspaceId: 'ws_1',
  teamId: 'team-1',
  number: 1,
  taskKey: 'KIT-1',
  repoBindingId: null,
  title: 'Task',
  description: null,
  acceptanceCriteriaJson: [],
  promise: null,
  outOfScopeJson: [],
  plannedPathsJson: [],
  domain: null,
  typeId: 'type-feature',
  stateId: 'team-1:Backlog',
  stateCategory: 'backlog',
  categorySince: null,
  priority: 0,
  assigneeId: null,
  creatorActorType: 'human',
  creatorActorId: 'user-1',
  pickupMoverId: null,
  originJson: { kind: 'manual' },
  parentId: null,
  missionId: null,
  milestoneId: null,
  targetBranch: null,
  sortKey: '0000000001',
  startedAt: null,
  completedAt: null,
  canceledAt: null,
  triagedAt: null,
  triageReason: null,
  snoozedUntil: null,
  snoozedBy: null,
  revision: 1,
  search: '',
  createdAt: toDate(0),
  updatedAt: toDate(0),
  ...overrides
})

/** The Task contract for a Backlog Task in Team `team-1`, keyed KIT-1. */
export const taskFixture = (overrides: Partial<Task> = {}): Task => ({
  id: 'task-1',
  taskKey: 'KIT-1',
  workspaceId: 'ws_1',
  teamId: 'team-1',
  number: 1,
  title: 'Task',
  acceptanceCriteria: [],
  state: { id: 'team-1:Backlog', name: 'Backlog', category: 'backlog' },
  projectedStatus: shownTaskStatus({ name: 'Backlog', category: 'backlog' }),
  priority: 'none',
  creator: { type: 'human', id: 'user-1' },
  origin: { kind: 'manual' },
  labels: [],
  revision: 1,
  createdAt: '1970-01-01T00:00:00.000Z',
  updatedAt: '1970-01-01T00:00:00.000Z',
  ...overrides
})
