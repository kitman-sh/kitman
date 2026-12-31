import { guard } from '@kitman/core/schema'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { createId, findForbiddenLiveEventDataPath, type LiveEvent, type LiveEventPayload } from '@kitman/core'
import { LiveEventPayload as LiveEventPayloadSchema } from '@kitman/core'
import type { ActorContext } from '../auth/actor-context'

const strictPayloadValidator = guard(LiveEventPayloadSchema)

type LiveEventData = { readonly [field: string]: JsonValue }

type TaskEventOperation = NonNullable<Parameters<typeof taskLiveEvent>[0]['eventOperation']>

export function strictEventKindForType(type: string): LiveEventPayload['kind'] | undefined {
  if (type.includes('task.dependency')) return 'task_dependency'

  if (type.includes('.change_request.')) return 'change_request'

  if (
    type.includes('task.thread_entry') ||
    type.includes('task.question') ||
    type.includes('task.answer') ||
    type.includes('task.asset') ||
    type.includes('task.link') ||
    type.includes('.memory.') ||
    type.includes('context_pack')
  )
    return 'task_detail'

  if (
    /^dev\.kitman\.task\.(?:created|updated|status\.changed|board\.moved|assignment\.changed|member\.changed|loop_binding\.changed)\.v1$/u.test(
      type
    )
  )
    return 'task'

  if (type.includes('.session.')) return 'session'

  if (type.includes('run.step.')) return 'step_attempt'

  if (type.includes('run_event')) return 'run_event'

  if (type.includes('run_message')) return 'run_message'

  if (type.includes('run_result')) return 'run_result'

  if (type.includes('loop_change')) return 'loop_change'

  if (type.includes('approval')) return 'approval'

  if (type.includes('runner.work_unit')) return 'work_unit'

  if (type.includes('runner_replica') || type.includes('runner.replica')) return 'runner_replica'

  if (type.includes('runner')) return 'runner'

  if (type.includes('run')) return 'run'

  if (type.includes('.loop.')) return 'loop'

  if (type.includes('selector')) return 'selector'

  if (type.includes('access')) return 'access'

  if (type.includes('decision_inbox')) return 'decision_inbox'

  return undefined
}

function taskEventOperation(type: string, operation: TaskEventOperation | undefined): TaskEventOperation {
  if (operation !== undefined) return operation

  if (type.includes('created')) return 'created'

  if (type.includes('status')) return 'status_changed'

  if (type.includes('assignment')) return 'assignment_changed'

  if (type.includes('moved')) return 'moved'

  return 'updated'
}

function stringDataValue(data: LiveEventData, primary: string, fallback: string) {
  const primaryValue = data[primary]

  if (RuntimeType.isString(primaryValue)) return primaryValue

  const fallbackValue = data[fallback]

  return RuntimeType.isString(fallbackValue) ? fallbackValue : undefined
}

export function taskLiveEvent(input: {
  readonly type: string
  readonly actor: ActorContext
  readonly workspaceId: string
  /** None for a Task outside any Team. */
  readonly teamId?: string | null
  readonly taskId: string
  readonly time: Date
  readonly data: LiveEventData
  readonly eventOperation?: 'created' | 'updated' | 'deleted' | 'status_changed' | 'assignment_changed' | 'moved'
  readonly omitTaskScope?: boolean
  readonly entityVersion?: string
  readonly clientMutationId?: string
  readonly subject?: string
  readonly source?: string
  readonly sessionId?: string
  readonly stepAttemptId?: string
  readonly agentIdentityId?: string
  readonly memoryId?: string
  readonly contextPackId?: string
}): LiveEvent {
  const { teamId, ...rest } = input
  const scoped = teamId === undefined || teamId === null ? rest : { ...rest, teamId }

  if (strictEventKindForType(input.type) === 'task') {
    const operation = taskEventOperation(input.type, input.eventOperation)
    const data = input.data
    const fromStatus = stringDataValue(data, 'fromStatus', 'from')
    const toStatus = stringDataValue(data, 'toStatus', 'to')

    return strictLiveEvent({
      ...scoped,
      entityVersion: input.entityVersion ?? input.time.toISOString(),
      data: {
        kind: 'task',
        operation,
        workspaceId: input.workspaceId,
        taskId: input.taskId,
        ...(RuntimeType.isString(data.title) ? { title: data.title } : undefined),
        ...(RuntimeType.isString(data.status) ? { status: data.status } : undefined),
        ...(operation === 'assignment_changed' || fromStatus === undefined
          ? undefined
          : { fromStatus, from: fromStatus }),
        ...(operation === 'assignment_changed' || toStatus === undefined ? undefined : { toStatus, to: toStatus }),
        ...(Array.isArray(data.changedFields)
          ? { changedFields: data.changedFields.filter((field): field is string => RuntimeType.isString(field)) }
          : undefined)
      }
    })
  }

  return liveEvent(scoped)
}

export function strictLiveEvent(input: {
  readonly type: string
  readonly actor: ActorContext
  readonly workspaceId: string
  readonly teamId?: string
  readonly taskId?: string
  readonly omitTaskScope?: boolean
  readonly time: Date
  readonly data: LiveEventPayload
  readonly entityVersion: string
  readonly clientMutationId?: string
  readonly subject?: string
  readonly source?: string
  readonly sessionId?: string
  readonly stepAttemptId?: string
  readonly agentIdentityId?: string
  readonly memoryId?: string
  readonly contextPackId?: string
}): LiveEvent {
  if (!strictPayloadValidator(input.data)) throw new Error('Invalid strict live event payload')
  const forbiddenPath = findForbiddenLiveEventDataPath(input.data, 'data', { allowCanonicalIds: true })

  if (forbiddenPath !== undefined)
    throw new Error(`Live event data contains forbidden secret-like field: ${forbiddenPath}`)
  const expectedKind = strictEventKindForType(input.type)

  if (expectedKind !== undefined && input.data.kind !== expectedKind)
    throw new Error(`Strict live event payload kind does not match event type: expected ${expectedKind}`)

  return liveEvent(input)
}

export function liveEvent(input: {
  readonly type: string
  readonly actor: ActorContext
  readonly workspaceId: string
  readonly teamId?: string
  readonly taskId?: string
  readonly omitTaskScope?: boolean
  readonly time: Date
  readonly data: LiveEventData
  readonly entityVersion?: string
  readonly clientMutationId?: string
  readonly subject?: string
  readonly source?: string
  readonly sessionId?: string
  readonly stepAttemptId?: string
  readonly agentIdentityId?: string
  readonly memoryId?: string
  readonly contextPackId?: string
}): LiveEvent {
  const subject =
    input.subject ??
    input.contextPackId ??
    input.memoryId ??
    input.stepAttemptId ??
    input.sessionId ??
    input.taskId ??
    input.workspaceId

  const expectedKind = strictEventKindForType(input.type)
  const data = normalizeAdvertisedPayload(input)

  if (expectedKind !== undefined && !strictPayloadValidator(data))
    throw new Error(`Invalid strict live event payload for advertised type: ${input.type}`)

  return {
    id: createId(),
    specversion: '1.0',
    type: input.type,
    source:
      input.source ??
      (input.taskId === undefined
        ? `/workspaces/${input.workspaceId}`
        : `/workspaces/${input.workspaceId}/tasks/${input.taskId}`),
    subject,
    time: input.time.toISOString(),
    datacontenttype: 'application/json',
    workspaceid: input.workspaceId,
    ...(input.teamId === undefined ? undefined : { teamid: input.teamId }),
    ...(input.omitTaskScope || input.taskId === undefined ? undefined : { taskid: input.taskId }),
    ...(input.sessionId === undefined ? undefined : { sessionid: input.sessionId }),
    ...(input.stepAttemptId === undefined ? undefined : { loopstepattemptid: input.stepAttemptId }),
    ...(input.agentIdentityId === undefined ? undefined : { agentidentityid: input.agentIdentityId }),
    ...(input.memoryId === undefined ? undefined : { memoryid: input.memoryId }),
    ...(input.contextPackId === undefined ? undefined : { contextpackid: input.contextPackId }),
    actorid: input.actor.actorId,
    actortype: input.actor.actorType,
    ...(input.entityVersion === undefined ? undefined : { entityVersion: input.entityVersion }),
    ...(input.clientMutationId === undefined ? undefined : { clientMutationId: input.clientMutationId }),
    data
  }
}

function normalizeAdvertisedPayload(input: {
  readonly type: string
  readonly workspaceId: string
  readonly teamId?: string
  readonly taskId?: string
  readonly sessionId?: string
  readonly stepAttemptId?: string
  readonly memoryId?: string
  readonly contextPackId?: string
  readonly subject?: string
  readonly entityVersion?: string
  readonly clientMutationId?: string
  readonly data: LiveEventData
}) {
  const expectedKind = strictEventKindForType(input.type)

  if (expectedKind === undefined || input.data.kind === expectedKind) return input.data
  const operation = strictOperationForType(input.type)

  const base = {
    kind: expectedKind,
    operation,
    workspaceId: input.workspaceId,
    ...(input.teamId === undefined ? undefined : { teamId: input.teamId }),
    ...(input.entityVersion === undefined ? undefined : { entityVersion: input.entityVersion }),
    ...(input.clientMutationId === undefined ? undefined : { clientMutationId: input.clientMutationId })
  }

  const field = (name: string) => (RuntimeType.isString(input.data[name]) ? input.data[name] : undefined)

  const optional = (name: string) => {
    const value = field(name)

    return value === undefined ? {} : { [name]: value }
  }

  switch (expectedKind) {
    case 'task_dependency': {
      const dependencyId = field('dependencyId') ?? input.subject
      const dependentTaskId = field('dependentTaskId') ?? input.taskId

      if (dependencyId === undefined || dependentTaskId === undefined) return input.data

      return {
        ...base,
        dependencyId,
        dependentTaskId,
        ...optional('blockingTaskId'),
        ...optional('reason'),
        ...(RuntimeType.isBoolean(input.data.redacted) ? { redacted: input.data.redacted } : undefined)
      }
    }

    case 'task_detail': {
      const detailKind = detailKindForType(input.type)

      const detailId =
        field('threadEntryId') ??
        field('assetId') ??
        field('linkId') ??
        field('memoryId') ??
        field('contextPackId') ??
        input.memoryId ??
        input.contextPackId ??
        input.subject

      if (detailKind === undefined || detailId === undefined) return input.data

      return {
        ...base,
        ...(input.taskId === undefined ? undefined : { taskId: input.taskId }),
        detailKind,
        detailId,
        detailOperation: detailOperationForType(input.type),
        ...optional('summary')
      }
    }

    case 'session': {
      const sessionId = field('sessionId') ?? input.sessionId ?? input.subject

      if (sessionId === undefined) return input.data

      return {
        ...base,
        sessionId,
        ...(input.taskId === undefined ? undefined : { taskId: input.taskId }),
        ...optional('status'),
        ...optional('summary')
      }
    }

    case 'step_attempt': {
      const stepAttemptId = field('stepAttemptId') ?? input.stepAttemptId ?? input.subject

      if (stepAttemptId === undefined) return input.data
      const status = field('status') ?? field('toStatus')

      return {
        ...base,
        stepAttemptId,
        ...(input.taskId === undefined ? undefined : { taskId: input.taskId }),
        ...(input.sessionId === undefined ? undefined : { sessionId: input.sessionId }),
        ...(status === undefined ? undefined : { status }),
        ...optional('runtimeKind'),
        ...optional('commandId')
      }
    }

    case 'run_event': {
      const runEventId = field('runEventId') ?? input.subject
      const eventKind = field('eventKind') ?? field('type')

      if (runEventId === undefined || eventKind === undefined) return input.data

      return {
        ...base,
        runEventId,
        ...(input.stepAttemptId === undefined ? undefined : { stepAttemptId: input.stepAttemptId }),
        ...optional('runId'),
        eventKind,
        ...optional('status'),
        ...(RuntimeType.isNumber(input.data.sequence) ? { sequence: input.data.sequence } : undefined),
        ...optional('summary')
      }
    }

    case 'run_message': {
      const runMessageId = field('runMessageId') ?? input.subject
      const senderRunId = field('senderRunId') ?? input.stepAttemptId
      const messageKind = field('messageKind') ?? field('type')

      if (runMessageId === undefined || senderRunId === undefined || messageKind === undefined) return input.data

      return {
        ...base,
        runMessageId,
        senderRunId,
        ...optional('recipientRunId'),
        ...optional('runId'),
        messageKind,
        ...(RuntimeType.isNumber(input.data.sequence) ? { sequence: input.data.sequence } : undefined),
        ...optional('summary')
      }
    }

    case 'run_result': {
      const runResultId = field('runResultId') ?? input.subject
      const outcome = field('outcome') ?? field('status')

      if (runResultId === undefined || outcome === undefined) return input.data

      return {
        ...base,
        runResultId,
        ...optional('runId'),
        ...(input.stepAttemptId === undefined ? undefined : { stepAttemptId: input.stepAttemptId }),
        ...optional('runId'),
        outcome,
        ...optional('summary'),
        ...(RuntimeType.isNumber(input.data.evidenceCount) ? { evidenceCount: input.data.evidenceCount } : undefined)
      }
    }

    case 'change_request': {
      const changeRequestId = field('changeRequestId')

      return changeRequestId === undefined ? input.data : { ...base, changeRequestId }
    }

    default:
      return input.data
  }
}

function strictOperationForType(type: string): LiveEventPayload['operation'] {
  if (type.includes('heartbeat')) return 'heartbeat'

  if (type.includes('status.changed')) return 'status_changed'

  if (type.includes('assignment.changed')) return 'assignment_changed'

  if (type.includes('lease.changed')) return 'lease_changed'

  if (type.includes('access.changed')) return 'access_changed'

  if (type.includes('acknowledged')) return 'changed'

  if (type.includes('completed') || type.includes('ended')) return 'completed'

  if (type.includes('claimed')) return 'claimed'

  if (type.includes('waived')) return 'waived'

  if (type.includes('available')) return 'available'

  if (type.includes('invalidated')) return 'invalidated'

  if (type.includes('accepted')) return 'approved'

  if (type.includes('rejected')) return 'rejected'

  if (type.includes('deprecated') || type.includes('deleted')) return 'deleted'

  if (type.includes('created') || type.includes('proposed') || type.includes('posted')) return 'created'

  return 'updated'
}

function detailKindForType(type: string) {
  if (type.includes('thread_entry') || type.includes('question') || type.includes('answer'))
    return 'thread_entry' as const

  if (type.includes('asset')) return 'asset' as const

  if (type.includes('link')) return 'link' as const

  if (type.includes('.memory.')) return 'memory' as const

  if (type.includes('context_pack')) return 'context_pack' as const
}

function detailOperationForType(type: string) {
  if (type.includes('available')) return 'available' as const

  if (type.includes('invalidated')) return 'invalidated' as const

  if (type.includes('deleted') || type.includes('deprecated')) return 'deleted' as const

  if (type.includes('accepted') || type.includes('rejected') || type.includes('reaction')) return 'updated' as const

  return 'created' as const
}
