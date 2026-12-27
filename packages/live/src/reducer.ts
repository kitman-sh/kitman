import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { LiveEventTypes } from '@kitman/core/browser'
import type { LiveEvent } from '@kitman/core/browser'
import { isLiveEvent, isLiveFrame, isValidLiveFrameOrder } from './validation'

type TaskProjection = {
  readonly id: string
  readonly workspaceId?: string | undefined
  readonly teamId?: string | undefined
  readonly status?: string | undefined
  readonly updatedAt?: string | undefined
}

/** A Task endpoint of a dependency; redacted references expose only IDs the reader may see. */
type LiveTaskReference =
  | { readonly redacted: true; readonly taskId?: string; readonly teamId?: string }
  | {
      readonly redacted: false
      readonly taskId: string
      readonly teamId: string
      readonly title: string
      readonly status: string
    }

type TaskDependencyProjection = {
  readonly id: string
  readonly workspaceId?: string | undefined
  readonly state?: string | undefined
  readonly dependentTask?: LiveTaskReference | undefined
  readonly blockingTask?: LiveTaskReference | undefined
  readonly reason?: string | undefined
  readonly createdAt?: string | undefined
  readonly updatedAt?: string | undefined
}

type SessionProjection = {
  readonly id: string
  readonly workspaceId?: string | undefined
  readonly teamId?: string | undefined
  readonly taskId?: string | undefined
  readonly status?: string | undefined
  readonly updatedAt?: string | undefined
}

type StepAttemptProjection = {
  readonly id: string
  readonly workspaceId?: string | undefined
  readonly teamId?: string | undefined
  readonly taskId?: string | undefined
  readonly sessionId?: string | undefined
  readonly agentIdentityId?: string | undefined
  readonly runtimeKind?: string | undefined
  readonly status?: string | undefined
  readonly updatedAt?: string | undefined
}

type MemoryProjection = {
  readonly id: string
  readonly workspaceId?: string | undefined
  readonly teamId?: string | undefined
  readonly taskId?: string | undefined
  readonly scopeType?: string | undefined
  readonly scopeId?: string | undefined
  readonly status?: string | undefined
  readonly confidence?: string | undefined
  readonly updatedAt?: string | undefined
}

type TaskAssetProjection = {
  readonly id: string
  readonly workspaceId?: string | undefined
  readonly teamId?: string | undefined
  readonly taskId?: string | undefined
  readonly sessionId?: string | undefined
  readonly filename?: string | undefined
  readonly contentType?: string | undefined
  readonly byteSize?: number | undefined
  readonly status?: string | undefined
  readonly updatedAt?: string | undefined
}

type TaskLinkProjection = {
  readonly id: string
  readonly workspaceId?: string | undefined
  readonly teamId?: string | undefined
  readonly taskId?: string | undefined
  readonly kind?: string | undefined
  readonly provider?: string | undefined
  readonly externalId?: string | undefined
  readonly deleted: boolean
  readonly updatedAt?: string | undefined
}

export type LiveEntityProjection = {
  readonly id: string
  readonly workspaceId?: string
  readonly teamId?: string
  readonly status?: string
  readonly updatedAt?: string
  readonly [key: string]: JsonValue | undefined
}

type ContextPackProjection = {
  readonly id: string
  readonly workspaceId?: string | undefined
  readonly teamId?: string | undefined
  readonly taskId?: string | undefined
  readonly mode?: string | undefined
  readonly invalidated: boolean
  readonly updatedAt?: string | undefined
}

type LiveStatusProjections = {
  readonly tasks: Readonly<Record<string, string>>
  readonly dependencies: Readonly<Record<string, string>>
  readonly sessions: Readonly<Record<string, string>>
  readonly stepAttempts: Readonly<Record<string, string>>
  readonly memories: Readonly<Record<string, string>>
  readonly assets: Readonly<Record<string, string>>
  readonly links: Readonly<Record<string, string>>
  readonly contextPacks: Readonly<Record<string, string>>
}

export type LiveProjectionState = {
  readonly appliedEventIds: readonly string[]
  readonly seenEventIds: Readonly<Record<string, true>>
  readonly tasks: Readonly<Record<string, TaskProjection>>
  readonly dependencies: Readonly<Record<string, TaskDependencyProjection>>
  readonly sessions: Readonly<Record<string, SessionProjection>>
  readonly stepAttempts: Readonly<Record<string, StepAttemptProjection>>
  readonly memories: Readonly<Record<string, MemoryProjection>>
  readonly assets: Readonly<Record<string, TaskAssetProjection>>
  readonly links: Readonly<Record<string, TaskLinkProjection>>
  readonly contextPacks: Readonly<Record<string, ContextPackProjection>>
  readonly entities: Readonly<Record<string, Readonly<Record<string, LiveEntityProjection>>>>
  readonly statuses: LiveStatusProjections
  readonly lastEventId?: string
  readonly appliedCursor?: string
  readonly pendingCursor?: string
  readonly acknowledgedCursor?: string
  readonly subscriptionId?: string
  readonly lastFrameSequence?: number
  readonly replayComplete: boolean
  readonly replayWatermarkApplied: boolean
  readonly isComplete: boolean
  readonly recovery?: LiveRecovery
  readonly pendingMutationIds: readonly string[]
}

type LiveRecovery = {
  readonly code: 'malformed_frame' | 'unknown_event' | 'missing_watermark' | 'cursor_expired' | 'reducer_failure'
  readonly message: string
}

export type LiveFrameApplyResult =
  | { readonly ok: true; readonly state: LiveProjectionState }
  | { readonly ok: false; readonly state: LiveProjectionState; readonly recovery: LiveRecovery }

type LiveProjectionStateSeed = Partial<
  Pick<
    LiveProjectionState,
    | 'tasks'
    | 'dependencies'
    | 'sessions'
    | 'stepAttempts'
    | 'memories'
    | 'assets'
    | 'links'
    | 'contextPacks'
    | 'entities'
  >
>

export function createLiveProjectionState(seed: LiveProjectionStateSeed = {}): LiveProjectionState {
  const statuses = statusesFromSeed(seed)

  return {
    appliedEventIds: [],
    seenEventIds: {},
    tasks: seed.tasks ?? {},
    dependencies: seed.dependencies ?? {},
    sessions: seed.sessions ?? {},
    stepAttempts: seed.stepAttempts ?? {},
    memories: seed.memories ?? {},
    assets: seed.assets ?? {},
    links: seed.links ?? {},
    contextPacks: seed.contextPacks ?? {},
    entities: seed.entities ?? {},
    statuses,
    isComplete: false,
    replayComplete: false,
    replayWatermarkApplied: false,
    pendingMutationIds: []
  }
}

/** Legacy event helper: arrival order is intentional. Framed consumers use applyLiveFrames. */
export function applyLiveEvents(state: LiveProjectionState, events: readonly LiveEvent[]) {
  return events.reduce(applyLiveEvent, state)
}

/** Apply a complete, validated transport batch atomically. Cursors are opaque and never sorted or subtracted. */
export function applyLiveFrames(state: LiveProjectionState, frames: readonly unknown[]): LiveFrameApplyResult {
  const invalid = () => recoveryResult(state, { code: 'malformed_frame', message: 'Live frame sequence is invalid' })

  if (!frames.every(isLiveFrame)) return invalid()

  const validBatchOrder = state.replayComplete
    ? frames.every(frame => frame.kind === 'live_event' || frame.kind === 'live_watermark')
    : isValidLiveFrameOrder(frames)

  if (!validBatchOrder) return invalid()

  let next = state
  const validFrames = frames

  try {
    for (const frame of validFrames) {
      if (next.subscriptionId !== undefined && frame.subscriptionId !== next.subscriptionId) {
        return recoveryResult(state, { code: 'malformed_frame', message: 'Frame subscription changed' })
      }

      if (next.lastFrameSequence !== undefined && frame.sequence !== next.lastFrameSequence + 1) {
        return recoveryResult(state, { code: 'malformed_frame', message: 'Frame sequence is not contiguous' })
      }

      if (next.replayComplete && (frame.kind === 'replay_event' || frame.kind === 'replay_complete')) {
        return recoveryResult(state, {
          code: 'malformed_frame',
          message: 'Replay frame received after replay completion'
        })
      }

      if (!next.replayComplete && (frame.kind === 'live_event' || frame.kind === 'live_watermark')) {
        return recoveryResult(state, {
          code: 'missing_watermark',
          message: 'Live frame received before replay completion'
        })
      }

      if (frame.kind === 'replay_event' || frame.kind === 'live_event') {
        if (!isLiveEvent(frame.event))
          return recoveryResult(state, { code: 'unknown_event', message: 'Live event rejected' })
        next = applyLiveEvent(next, frame.event)
      } else if (frame.kind === 'replay_complete' || frame.kind === 'live_watermark') {
        next = { ...next, pendingCursor: frame.scannedThrough }

        if (frame.kind === 'replay_complete') next = { ...next, replayComplete: true, replayWatermarkApplied: true }
      }

      next = { ...next, subscriptionId: frame.subscriptionId, lastFrameSequence: frame.sequence }
    }

    if (!state.replayComplete && !next.replayComplete) {
      return recoveryResult(state, {
        code: 'missing_watermark',
        message: 'Replay did not provide a completion watermark'
      })
    }

    const { recovery: _recovery, ...withoutRecovery } = next

    return { ok: true, state: withoutRecovery }
  } catch (cause) {
    return recoveryResult(state, {
      code: 'reducer_failure',
      message: cause instanceof Error ? cause.message : 'Reducer failed'
    })
  }
}

export function requireLiveRecovery(
  state: LiveProjectionState,
  code: LiveRecovery['code'],
  message: string
): LiveProjectionState {
  return { ...state, isComplete: false, recovery: { code, message } }
}

function recoveryResult(state: LiveProjectionState, recovery: LiveRecovery): LiveFrameApplyResult {
  return { ok: false, state: { ...state, isComplete: false, recovery }, recovery }
}

export function applyLiveEvent(state: LiveProjectionState, event: LiveEvent): LiveProjectionState {
  if (state.seenEventIds[event.id] === true) return state

  return rememberEvent(applyEventByType(state, event), event)
}

function applyEventByType(state: LiveProjectionState, event: LiveEvent): LiveProjectionState {
  switch (event.type) {
    case LiveEventTypes.TaskCreated:
    case LiveEventTypes.TaskUpdated:
    case LiveEventTypes.TaskStatusChanged:
      return applyTaskStatus(state, event)
    case LiveEventTypes.TaskMemberChanged:
    case LiveEventTypes.TaskThreadReactionChanged:
    case LiveEventTypes.RunSessionUpdateCreated:
    case LiveEventTypes.RunTranscriptAppended:
      return state
    case LiveEventTypes.TaskDependencyCreated:
      return applyDependencyUpsert(state, event)
    case LiveEventTypes.SessionCreated:
    case LiveEventTypes.SessionEnded:
    case LiveEventTypes.SessionUpdateCreated:
      return applySession(state, event)
    case LiveEventTypes.RunStepChanged:
      return applyStepAttempt(state, event)
    case LiveEventTypes.MemoryProposed:
    case LiveEventTypes.MemoryAccepted:
    case LiveEventTypes.MemoryRejected:
    case LiveEventTypes.MemoryDeprecated:
      return applyMemory(state, event)
    case LiveEventTypes.TaskAssetCreated:
    case LiveEventTypes.TaskAssetAvailable:
    case LiveEventTypes.TaskAssetDeleted:
      return applyAsset(state, event)
    case LiveEventTypes.TaskLinkCreated:
    case LiveEventTypes.TaskLinkDeleted:
      return applyLink(state, event)
    case LiveEventTypes.ContextPackCreated:
    case LiveEventTypes.ContextPackInvalidated:
      return applyContextPack(state, event)
    default:
      return applyCanonicalEntityEvent(state, event)
  }
}

interface EntityEventCollectionIndex {
  readonly [eventType: string]: string
}

const entityEventCollections: EntityEventCollectionIndex = {
  [LiveEventTypes.LoopCreated]: 'loops',
  [LiveEventTypes.LoopUpdated]: 'loops',
  [LiveEventTypes.LoopStatusChanged]: 'loops',
  [LiveEventTypes.RunCreated]: 'runs',
  [LiveEventTypes.RunStatusChanged]: 'runs',
  [LiveEventTypes.RunStepChanged]: 'runs',
  [LiveEventTypes.LoopChangeCreated]: 'loopChanges',
  [LiveEventTypes.LoopChangeUpdated]: 'loopChanges',
  [LiveEventTypes.ApprovalRequested]: 'approvals',
  [LiveEventTypes.ApprovalResolved]: 'approvals',
  [LiveEventTypes.RunnerCreated]: 'runners',
  [LiveEventTypes.RunnerUpdated]: 'runners',
  [LiveEventTypes.RunnerStatusChanged]: 'runners',
  [LiveEventTypes.RunnerHeartbeatRecorded]: 'runners',
  [LiveEventTypes.RunnerReplicaCreated]: 'runnerReplicas',
  [LiveEventTypes.RunnerReplicaUpdated]: 'runnerReplicas',
  [LiveEventTypes.RunnerReplicaStatusChanged]: 'runnerReplicas',
  [LiveEventTypes.RunnerReplicaHeartbeatRecorded]: 'runnerReplicas',
  [LiveEventTypes.RunnerWorkUnitCreated]: 'workUnits',
  [LiveEventTypes.RunnerWorkUnitLeaseChanged]: 'workUnits',
  [LiveEventTypes.RunnerWorkUnitStatusChanged]: 'workUnits',
  [LiveEventTypes.RunnerWorkUnitHeartbeatRecorded]: 'workUnits',
  [LiveEventTypes.SelectorChanged]: 'selectors',
  [LiveEventTypes.AccessChanged]: 'selectors',
  [LiveEventTypes.TaskThreadEntryCreated]: 'details',
  [LiveEventTypes.TaskQuestionPosted]: 'details',
  [LiveEventTypes.TaskAnswerPosted]: 'details',
  [LiveEventTypes.RunEventCreated]: 'details',
  [LiveEventTypes.RunMessageCreated]: 'details',
  [LiveEventTypes.RunResultRecorded]: 'details',
  [LiveEventTypes.TaskDependencyCreated]: 'details',
  [LiveEventTypes.TaskAssetCreated]: 'details',
  [LiveEventTypes.TaskAssetAvailable]: 'details',
  [LiveEventTypes.TaskAssetDeleted]: 'details',
  [LiveEventTypes.TaskLinkCreated]: 'details',
  [LiveEventTypes.TaskLinkDeleted]: 'details',
  [LiveEventTypes.MemoryProposed]: 'details',
  [LiveEventTypes.MemoryAccepted]: 'details',
  [LiveEventTypes.MemoryRejected]: 'details',
  [LiveEventTypes.MemoryDeprecated]: 'details',
  [LiveEventTypes.ContextPackCreated]: 'details',
  [LiveEventTypes.ContextPackInvalidated]: 'details'
}

function applyCanonicalEntityEvent(state: LiveProjectionState, event: LiveEvent): LiveProjectionState {
  const collection = entityEventCollections[event.type]

  // Nothing here shows it. Refusing it would end the subscription, and with it everything that comes after.
  if (collection === undefined) return state

  const detailIds: EntityEventCollectionIndex = {
    [LiveEventTypes.TaskThreadEntryCreated]: 'entryId',
    [LiveEventTypes.TaskQuestionPosted]: 'questionId',
    [LiveEventTypes.TaskAnswerPosted]: 'answerId',
    [LiveEventTypes.RunEventCreated]: 'runEventId',
    [LiveEventTypes.RunMessageCreated]: 'runMessageId',
    [LiveEventTypes.RunResultRecorded]: 'runResultId'
  }

  const detailId = detailIds[event.type]

  const id =
    stringValue(event.data, 'id') ??
    (detailId === undefined ? undefined : stringValue(event.data, detailId)) ??
    stringValue(event.data, `${collection.slice(0, -1)}Id`) ??
    event.subject

  if (id === undefined) return state

  const deleted =
    event.type.endsWith('.deleted.v1') ||
    stringValue(event.data, 'operation') === 'delete' ||
    stringValue(event.data, 'status') === 'deleted'

  const current = state.entities[collection] ?? {}
  const status = stringValue(event.data, 'status')

  const value = mergeProjection(current[id], {
    id,
    workspaceId: event.workspaceid,
    ...(event.teamid === undefined ? undefined : { teamId: event.teamid }),
    ...(status === undefined ? undefined : { status }),
    updatedAt: event.time,
    ...event.data
  })

  return {
    ...state,
    entities: { ...state.entities, [collection]: deleted ? removeKey(current, id) : { ...current, [id]: value } }
  }
}

function applyTaskStatus(state: LiveProjectionState, event: LiveEvent): LiveProjectionState {
  const taskId = stringValue(event.data, 'taskId') ?? event.taskid

  if (taskId === undefined) return state

  const status =
    stringValue(event.data, 'to') ?? stringValue(event.data, 'toStatus') ?? stringValue(event.data, 'status')

  const task = mergeProjection(state.tasks[taskId], {
    id: taskId,
    workspaceId: event.workspaceid,
    teamId: event.teamid,
    ...(status === undefined ? undefined : { status }),
    updatedAt: event.time
  })

  return {
    ...state,
    tasks: { ...state.tasks, [taskId]: task },
    statuses:
      status === undefined
        ? state.statuses
        : { ...state.statuses, tasks: { ...state.statuses.tasks, [taskId]: status } }
  }
}

function applyDependencyUpsert(state: LiveProjectionState, event: LiveEvent): LiveProjectionState {
  const dependency = dependencyFromEvent(event)

  if (dependency === undefined) return state
  const merged = mergeDependency(state.dependencies[dependency.id], dependency)
  const status = merged.state

  return {
    ...state,
    dependencies: { ...state.dependencies, [merged.id]: merged },
    statuses:
      status === undefined
        ? state.statuses
        : { ...state.statuses, dependencies: { ...state.statuses.dependencies, [merged.id]: status } }
  }
}

function applySession(state: LiveProjectionState, event: LiveEvent): LiveProjectionState {
  const sessionId = stringValue(event.data, 'sessionId') ?? event.sessionid

  if (sessionId === undefined) return state
  const status = event.type === LiveEventTypes.SessionEnded ? 'ended' : stringValue(event.data, 'status')

  const session = mergeProjection(state.sessions[sessionId], {
    id: sessionId,
    workspaceId: event.workspaceid,
    teamId: event.teamid,
    taskId: event.taskid,
    ...(status === undefined ? undefined : { status }),
    updatedAt: event.time
  })

  return {
    ...state,
    sessions: { ...state.sessions, [sessionId]: session },
    statuses:
      status === undefined
        ? state.statuses
        : { ...state.statuses, sessions: { ...state.statuses.sessions, [sessionId]: status } }
  }
}

function applyStepAttempt(state: LiveProjectionState, event: LiveEvent): LiveProjectionState {
  const stepAttemptId = stringValue(event.data, 'stepAttemptId') ?? event.loopstepattemptid

  if (stepAttemptId === undefined) return state
  const status = stringValue(event.data, 'toStatus') ?? stringValue(event.data, 'status')
  const runtimeKind = stringValue(event.data, 'runtimeKind')

  const attempt = mergeProjection(state.stepAttempts[stepAttemptId], {
    id: stepAttemptId,
    workspaceId: event.workspaceid,
    teamId: event.teamid,
    taskId: event.taskid,
    sessionId: event.sessionid,
    agentIdentityId: event.agentidentityid,
    ...(runtimeKind === undefined ? undefined : { runtimeKind }),
    ...(status === undefined ? undefined : { status }),
    updatedAt: event.time
  })

  return {
    ...state,
    stepAttempts: { ...state.stepAttempts, [stepAttemptId]: attempt },
    statuses:
      status === undefined
        ? state.statuses
        : { ...state.statuses, stepAttempts: { ...state.statuses.stepAttempts, [stepAttemptId]: status } }
  }
}

function applyMemory(state: LiveProjectionState, event: LiveEvent): LiveProjectionState {
  const memoryId = stringValue(event.data, 'memoryId') ?? event.memoryid

  if (memoryId === undefined) return state
  const status = stringValue(event.data, 'to') ?? stringValue(event.data, 'status')
  const confidence = stringValue(event.data, 'confidence')
  const scopeType = stringValue(event.data, 'scopeType')
  const scopeId = stringValue(event.data, 'scopeId')

  const memory = mergeProjection(state.memories[memoryId], {
    id: memoryId,
    workspaceId: event.workspaceid,
    teamId: event.teamid,
    taskId: event.taskid,
    ...(scopeType === undefined ? undefined : { scopeType }),
    ...(scopeId === undefined ? undefined : { scopeId }),
    ...(status === undefined ? undefined : { status }),
    ...(confidence === undefined ? undefined : { confidence }),
    updatedAt: event.time
  })

  return {
    ...state,
    memories: { ...state.memories, [memoryId]: memory },
    statuses:
      status === undefined
        ? state.statuses
        : { ...state.statuses, memories: { ...state.statuses.memories, [memoryId]: status } }
  }
}

function applyAsset(state: LiveProjectionState, event: LiveEvent): LiveProjectionState {
  const assetId = stringValue(event.data, 'assetId')

  if (assetId === undefined) return state
  const status = stringValue(event.data, 'status')
  const filename = stringValue(event.data, 'filename')
  const contentType = stringValue(event.data, 'contentType')
  const byteSize = numberValue(event.data, 'byteSize')

  const asset = mergeProjection(state.assets[assetId], {
    id: assetId,
    workspaceId: event.workspaceid,
    teamId: event.teamid,
    taskId: event.taskid,
    sessionId: event.sessionid,
    ...(filename === undefined ? undefined : { filename }),
    ...(contentType === undefined ? undefined : { contentType }),
    ...(byteSize === undefined ? undefined : { byteSize }),
    ...(status === undefined ? undefined : { status }),
    updatedAt: event.time
  })

  return {
    ...state,
    assets: { ...state.assets, [assetId]: asset },
    statuses:
      status === undefined
        ? state.statuses
        : { ...state.statuses, assets: { ...state.statuses.assets, [assetId]: status } }
  }
}

function applyLink(state: LiveProjectionState, event: LiveEvent): LiveProjectionState {
  const linkId = stringValue(event.data, 'linkId') ?? event.subject

  if (linkId === undefined) return state
  const deleted = event.type === LiveEventTypes.TaskLinkDeleted
  const status = deleted ? 'deleted' : 'active'
  const kind = stringValue(event.data, 'kind')
  const provider = stringValue(event.data, 'provider')
  const externalId = stringValue(event.data, 'externalId')

  const link = mergeProjection(state.links[linkId], {
    id: linkId,
    workspaceId: event.workspaceid,
    teamId: event.teamid,
    taskId: event.taskid,
    ...(kind === undefined ? undefined : { kind }),
    ...(provider === undefined ? undefined : { provider }),
    ...(externalId === undefined ? undefined : { externalId }),
    deleted,
    updatedAt: event.time
  })

  return {
    ...state,
    links: { ...state.links, [linkId]: link },
    statuses: { ...state.statuses, links: { ...state.statuses.links, [linkId]: status } }
  }
}

function applyContextPack(state: LiveProjectionState, event: LiveEvent): LiveProjectionState {
  const contextPackId = stringValue(event.data, 'contextPackId') ?? event.contextpackid

  if (contextPackId === undefined) return state
  const invalidated = event.type === LiveEventTypes.ContextPackInvalidated
  const status = invalidated ? 'invalidated' : 'created'
  const mode = stringValue(event.data, 'mode')

  const contextPack = mergeProjection(state.contextPacks[contextPackId], {
    id: contextPackId,
    workspaceId: event.workspaceid,
    teamId: event.teamid,
    taskId: event.taskid,
    ...(mode === undefined ? undefined : { mode }),
    invalidated,
    updatedAt: event.time
  })

  return {
    ...state,
    contextPacks: { ...state.contextPacks, [contextPackId]: contextPack },
    statuses: { ...state.statuses, contextPacks: { ...state.statuses.contextPacks, [contextPackId]: status } }
  }
}

function rememberEvent(state: LiveProjectionState, event: LiveEvent): LiveProjectionState {
  const mutationId = event.clientMutationId

  const pendingMutationIds = mutationId
    ? state.pendingMutationIds.filter(id => id !== mutationId)
    : state.pendingMutationIds

  const appliedEventIds = [...state.appliedEventIds, event.id]
  const evicted = appliedEventIds.length > 1000 ? appliedEventIds[appliedEventIds.length - 1001] : undefined
  const seenEventIds = { ...state.seenEventIds, [event.id]: true } satisfies Record<string, true>

  if (evicted !== undefined) delete seenEventIds[evicted]

  return {
    ...state,
    appliedEventIds: appliedEventIds.slice(-1000),
    seenEventIds,
    lastEventId: event.id,
    ...(event.cursor === undefined ? undefined : { pendingCursor: event.cursor }),
    pendingMutationIds
  }
}

function dependencyFromEvent(event: LiveEvent): TaskDependencyProjection | undefined {
  const embedded = embeddedDependency(event)

  if (embedded !== undefined) return embedded
  const dependencyId = stringValue(event.data, 'dependencyId') ?? event.subject

  if (dependencyId === undefined) return undefined
  const state = stringValue(event.data, 'state')
  const blockingTaskId = stringValue(event.data, 'blockingTaskId')

  return {
    id: dependencyId,
    workspaceId: event.workspaceid,
    ...(state === undefined ? undefined : { state }),
    ...(event.taskid === undefined
      ? undefined
      : {
          dependentTask: {
            redacted: true as const,
            taskId: event.taskid,
            ...(event.teamid === undefined ? undefined : { teamId: event.teamid })
          }
        }),
    ...(blockingTaskId === undefined
      ? undefined
      : { blockingTask: { redacted: true as const, taskId: blockingTaskId } }),
    updatedAt: event.time
  }
}

function embeddedDependency(event: LiveEvent): TaskDependencyProjection | undefined {
  const value = recordValue(event.data, 'dependency')

  if (value === undefined) return undefined
  const id = stringValue(value, 'id')

  if (id === undefined) return undefined
  const state = stringValue(value, 'state')
  const workspaceId = stringValue(value, 'workspaceId')
  const reason = stringValue(value, 'reason')
  const createdAt = stringValue(value, 'createdAt')
  const updatedAt = stringValue(value, 'updatedAt')
  const dependentTask = taskReferenceValue(value.dependentTask)
  const blockingTask = taskReferenceValue(value.blockingTask)

  return {
    id,
    ...(workspaceId === undefined ? undefined : { workspaceId }),
    ...(state === undefined ? undefined : { state }),
    ...(dependentTask === undefined ? undefined : { dependentTask }),
    ...(blockingTask === undefined ? undefined : { blockingTask }),
    ...(reason === undefined ? undefined : { reason }),
    ...(createdAt === undefined ? undefined : { createdAt }),
    ...(updatedAt === undefined ? undefined : { updatedAt })
  }
}

function statusesFromSeed(seed: LiveProjectionStateSeed): LiveStatusProjections {
  return {
    tasks: statusRecord(seed.tasks),
    dependencies: statusRecord(seed.dependencies, dependency => dependency.state ?? 'unknown'),
    sessions: statusRecord(seed.sessions),
    stepAttempts: statusRecord(seed.stepAttempts),
    memories: statusRecord(seed.memories),
    assets: statusRecord(seed.assets),
    links: statusRecord(seed.links, link => (link.deleted ? 'deleted' : 'active')),
    contextPacks: statusRecord(seed.contextPacks, contextPack => (contextPack.invalidated ? 'invalidated' : 'created'))
  }
}

function statusRecord<T extends { readonly status?: string | undefined }>(
  values: Readonly<Record<string, T>> | undefined
): Record<string, string>
function statusRecord<T>(
  values: Readonly<Record<string, T>> | undefined,
  status: (value: T) => string
): Record<string, string>
function statusRecord<T extends { readonly status?: string | undefined }>(
  values: Readonly<Record<string, T>> | undefined,
  status?: (value: T) => string
) {
  const result: Record<string, string> = {}

  for (const [id, value] of Object.entries(values ?? {})) {
    const next = status === undefined ? value.status : status(value)

    if (next !== undefined) result[id] = next
  }

  return result
}

function mergeProjection<T>(existing: T | undefined, patch: T): T {
  return { ...existing, ...patch }
}

function mergeDependency(
  existing: TaskDependencyProjection | undefined,
  patch: TaskDependencyProjection
): TaskDependencyProjection {
  const dependentTask = moreSpecificReference(existing?.dependentTask, patch.dependentTask)
  const blockingTask = moreSpecificReference(existing?.blockingTask, patch.blockingTask)
  const merged = { ...existing, ...patch }

  return {
    ...merged,
    ...(dependentTask === undefined ? undefined : { dependentTask }),
    ...(blockingTask === undefined ? undefined : { blockingTask })
  }
}

function moreSpecificReference(existing: LiveTaskReference | undefined, patch: LiveTaskReference | undefined) {
  if (existing === undefined) return patch

  if (patch === undefined) return existing

  return referenceSpecificity(patch) > referenceSpecificity(existing) ? patch : existing
}

function referenceSpecificity(value: LiveTaskReference) {
  return Object.keys(value).length
}

function taskReferenceValue<ValueType>(value: ValueType): LiveTaskReference | undefined {
  if (!isRecord(value)) return undefined

  if (value.redacted === true) {
    const taskId = stringValue(value, 'taskId')
    const teamId = stringValue(value, 'teamId')

    return {
      redacted: true,
      ...(taskId === undefined ? undefined : { taskId }),
      ...(teamId === undefined ? undefined : { teamId })
    }
  }

  if (value.redacted === false) {
    const taskId = stringValue(value, 'taskId')
    const teamId = stringValue(value, 'teamId')
    const title = stringValue(value, 'title')
    const status = stringValue(value, 'status')

    if (taskId === undefined || teamId === undefined || title === undefined || status === undefined) return undefined

    return { redacted: false, taskId, teamId, title, status }
  }

  return undefined
}

function removeKey<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  const { [key]: _removed, ...rest } = record

  return rest
}

type LiveEventData = { readonly [key: string]: JsonValue }

function stringValue(value: LiveEventData, key: string) {
  const item = value[key]

  return RuntimeType.isString(item) && item.length > 0 ? item : undefined
}

function numberValue(value: LiveEventData, key: string) {
  const item = value[key]

  return RuntimeType.isNumber(item) ? item : undefined
}

function recordValue(value: LiveEventData, key: string): LiveEventData | undefined {
  const item = value[key]

  return isRecord(item) ? item : undefined
}

function isRecord<ValueType>(value: ValueType): value is ValueType & LiveEventData {
  return RuntimeType.isObject(value) && value !== null && !Array.isArray(value)
}
