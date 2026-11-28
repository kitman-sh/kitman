import { InternalError } from '../http-error'
import { parseDate } from '@kitman/core/time'
import {
  A2aDefaultInputModes,
  A2aDefaultOutputModes,
  A2aProtocolVersion,
  type Session,
  type A2aAgentCard,
  type A2aArtifact,
  type A2aAgentSkill,
  type A2aMessage,
  type A2aSecurityRequirement,
  type A2aSecurityScheme,
  type A2aTask,
  type A2aTaskState,
  type A2aTaskStatus,
  type A2aTaskStatusUpdateEvent,
  type Task,
  type TaskAsset,
  type TaskExecutionRecord,
  type TaskExecutionRecordStepAttempt,
  type TaskLink,
  type TaskThreadEntry
} from '@kitman/core'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import type { ActorContext } from '../auth/actor-context'

interface A2aAgentCardRequest {
  readonly requestUrl: string
}

export interface A2aTaskMappingInput {
  readonly disclosure?: 'authorized' | 'redacted'
  readonly task: Task
  readonly session?: Session
  readonly threadEntries?: readonly TaskThreadEntry[]
  readonly links?: readonly TaskLink[]
  readonly assets?: readonly TaskAsset[]
  readonly executionRecord?: TaskExecutionRecord
}

export interface A2aTaskStatusUpdateMappingInput {
  readonly task: Task
  readonly session?: Session
  readonly executionRecord?: TaskExecutionRecord
}

interface A2aBridgeServiceValue {
  readonly getPublicAgentCard: (input: A2aAgentCardRequest) => Effect.Effect<A2aAgentCard, Error>
  readonly getExtendedAgentCard: (actor: ActorContext, input: A2aAgentCardRequest) => Effect.Effect<A2aAgentCard, Error>
  readonly mapTask: (input: A2aTaskMappingInput) => Effect.Effect<A2aTask, Error>
  readonly mapTaskStatusUpdate: (
    input: A2aTaskStatusUpdateMappingInput
  ) => Effect.Effect<A2aTaskStatusUpdateEvent, Error>
}

export class A2aBridgeService extends Context.Service<A2aBridgeService, A2aBridgeServiceValue>()('A2aBridgeService') {}

const bearerSchemeName = 'kitmanBearer'

const bearerSecurityScheme: A2aSecurityScheme = {
  httpAuthSecurityScheme: {
    scheme: 'Bearer',
    bearerFormat: 'JWT',
    description: 'Kitman user OAuth or Agent Auth bearer token.'
  }
}

const bearerSecurityRequirement: A2aSecurityRequirement = {
  schemes: { [bearerSchemeName]: { list: [] } }
}

const defaultInputModes = () => [...A2aDefaultInputModes]

const defaultOutputModes = () => [...A2aDefaultOutputModes]

function publicSkill(): A2aAgentSkill {
  return {
    id: 'kitman-task-coordination',
    name: 'Kitman Task Coordination',
    description: 'Coordinate authorized Kitman task-centered agent work through A2A-compatible operations.',
    tags: ['kitman', 'tasks', 'sessions', 'step-attempts'],
    inputModes: defaultInputModes(),
    outputModes: defaultOutputModes(),
    securityRequirements: [bearerSecurityRequirement]
  }
}

function extendedSkills(): readonly A2aAgentSkill[] {
  return [
    publicSkill(),
    {
      id: 'kitman-authorized-task-state',
      name: 'Authorized Task State',
      description:
        'Read authorized task status, session updates, dependency state, and artifact references without exposing private work content during discovery.',
      tags: ['tasks', 'sessions', 'dependencies', 'artifacts'],
      inputModes: defaultInputModes(),
      outputModes: defaultOutputModes(),
      securityRequirements: [bearerSecurityRequirement]
    },
    {
      id: 'kitman-loop-step-delivery',
      name: 'Loop Step Delivery Reporting',
      description: 'Report authorized StepAttempt status and safe delivery evidence.',
      tags: ['step-attempts', 'runs', 'delivery'],
      inputModes: defaultInputModes(),
      outputModes: defaultOutputModes(),
      securityRequirements: [bearerSecurityRequirement]
    }
  ]
}

function urlFromRequest(path: string, requestUrl: string) {
  return Effect.try({
    try: () => new URL(path, requestUrl).toString(),
    catch: () => new InternalError({ message: 'Invalid A2A Agent Card request URL' })
  })
}

function originFromRequest(requestUrl: string) {
  return Effect.try({
    try: () => new URL(requestUrl).origin,
    catch: () => new InternalError({ message: 'Invalid A2A Agent Card request URL' })
  })
}

const makeAgentCard = (input: { readonly requestUrl: string; readonly skills: readonly A2aAgentSkill[] }) =>
  Effect.gen(function* () {
    const endpointUrl = yield* urlFromRequest('/v1/a2a', input.requestUrl)
    const origin = yield* originFromRequest(input.requestUrl)

    return {
      name: 'Kitman',
      description: 'Task-centered coordination for authorized human and agent work.',
      supportedInterfaces: [
        {
          url: endpointUrl,
          protocolBinding: 'HTTP+JSON',
          protocolVersion: A2aProtocolVersion
        }
      ],
      provider: {
        organization: 'Kitman',
        url: origin
      },
      version: '1.0.0',
      capabilities: {
        streaming: false,
        pushNotifications: false,
        extendedAgentCard: true
      },
      securitySchemes: { [bearerSchemeName]: bearerSecurityScheme },
      securityRequirements: [bearerSecurityRequirement],
      defaultInputModes: defaultInputModes(),
      defaultOutputModes: defaultOutputModes(),
      skills: [...input.skills]
    } satisfies A2aAgentCard
  })

function contextIdFor(input: { readonly task: Task; readonly session?: Session }) {
  return input.session?.id ?? input.task.id
}

function latestStepAttempt(executionRecord: TaskExecutionRecord | undefined) {
  let latest: TaskExecutionRecordStepAttempt | undefined

  for (const entry of executionRecord?.items ?? []) {
    if (entry.kind !== 'step_attempt') continue

    if (
      latest === undefined ||
      (parseDate(entry.stepAttempt.updatedAt)?.getTime() ?? Number.NaN) >
        (parseDate(latest.updatedAt)?.getTime() ?? Number.NaN)
    )
      latest = entry.stepAttempt
  }

  return latest
}

function taskStateFromStepAttempt(status: TaskExecutionRecordStepAttempt['status']): A2aTaskState {
  switch (status) {
    case 'pending':
      return 'TASK_STATE_SUBMITTED'
    case 'running':
      return 'TASK_STATE_WORKING'
    case 'waiting':
    case 'blocked':
      return 'TASK_STATE_INPUT_REQUIRED'
    case 'completed':
      return 'TASK_STATE_COMPLETED'
    case 'failed':
      return 'TASK_STATE_FAILED'
    case 'canceled':
      return 'TASK_STATE_CANCELED'
  }
}

function taskStateFor(input: { readonly task: Task; readonly stepAttempt?: TaskExecutionRecordStepAttempt }) {
  return input.stepAttempt === undefined ? 'TASK_STATE_SUBMITTED' : taskStateFromStepAttempt(input.stepAttempt.status)
}

function statusTimestampFor(input: {
  readonly task: Task
  readonly session?: Session
  readonly stepAttempt?: TaskExecutionRecordStepAttempt
}) {
  return input.stepAttempt?.updatedAt ?? input.session?.endedAt ?? input.session?.updatedAt ?? input.task.updatedAt
}

function statusTextFor(input: {
  readonly task: Task
  readonly session?: Session
  readonly stepAttempt?: TaskExecutionRecordStepAttempt
}) {
  if (input.stepAttempt !== undefined) return `Step attempt status: ${input.stepAttempt.status}.`

  if (input.session?.status === 'ended') return 'Session ended.'

  return `Task state: ${input.task.state.name}.`
}

function statusMessageFor(input: {
  readonly task: Task
  readonly session?: Session
  readonly stepAttempt?: TaskExecutionRecordStepAttempt
}): A2aMessage {
  const timestamp = statusTimestampFor(input)

  return {
    messageId: `status:${input.task.id}:${timestamp}`,
    contextId: contextIdFor(input),
    taskId: input.task.id,
    role: 'ROLE_AGENT',
    parts: [{ text: statusTextFor(input), mediaType: 'text/plain' }]
  }
}

function taskStatusFor(input: {
  readonly task: Task
  readonly session?: Session
  readonly stepAttempt?: TaskExecutionRecordStepAttempt
}): A2aTaskStatus {
  return {
    state: taskStateFor(input),
    message: statusMessageFor(input),
    timestamp: statusTimestampFor(input)
  }
}

function taskMetadata(input: A2aTaskMappingInput, stepAttempt: TaskExecutionRecordStepAttempt | undefined) {
  if (input.disclosure === 'redacted') {
    return {
      kitman: {
        redacted: true,
        taskStatus: input.task.state.name
      }
    }
  }

  return {
    kitman: {
      title: input.task.title,
      taskStatus: input.task.state.name,
      labels: [...input.task.labels],
      acceptanceCriteriaCount: input.task.acceptanceCriteria.length,
      ...(input.session === undefined ? undefined : { sessionStatus: input.session.status }),
      ...(stepAttempt === undefined
        ? undefined
        : {
            stepAttemptStatus: stepAttempt.status,
            runId: stepAttempt.runId,
            stepKey: stepAttempt.stepKey
          })
    }
  }
}

function messageRoleFor(entry: TaskThreadEntry) {
  return entry.actorType === 'agent' ? 'ROLE_AGENT' : 'ROLE_USER'
}

function shouldMapThreadEntryToMessage(entry: TaskThreadEntry) {
  return entry.kind !== 'file_reference' && entry.kind !== 'link'
}

function threadEntryMessage(entry: TaskThreadEntry, contextId: string): A2aMessage | undefined {
  if (!shouldMapThreadEntryToMessage(entry)) return undefined

  return {
    messageId: entry.id,
    contextId,
    taskId: entry.taskId,
    role: messageRoleFor(entry),
    parts: [{ text: entry.content, mediaType: 'text/plain' }],
    metadata: {
      kitman: {
        threadEntryId: entry.id,
        kind: entry.kind,
        ...(entry.sessionId === undefined ? undefined : { sessionId: entry.sessionId })
      }
    }
  }
}

function linkArtifact(link: TaskLink): A2aArtifact {
  return {
    artifactId: `link:${link.id}`,
    name: link.title ?? link.kind,
    parts: [{ url: link.url, mediaType: 'text/uri-list' }],
    metadata: {
      kitman: {
        kind: 'task_link',
        linkKind: link.kind,
        ...(link.provider === undefined ? undefined : { provider: link.provider }),
        ...(link.externalId === undefined ? undefined : { externalId: link.externalId })
      }
    }
  }
}

function assetArtifact(asset: TaskAsset): A2aArtifact {
  return {
    artifactId: `asset:${asset.id}`,
    name: asset.filename,
    ...(asset.description === undefined ? undefined : { description: asset.description }),
    parts: [
      {
        data: {
          assetId: asset.id,
          filename: asset.filename,
          contentType: asset.contentType,
          byteSize: asset.byteSize,
          checksumSha256: asset.checksumSha256,
          status: asset.status
        },
        mediaType: 'application/json'
      }
    ],
    metadata: {
      kitman: {
        kind: 'task_asset',
        status: asset.status,
        ...(asset.sessionId === undefined ? undefined : { sessionId: asset.sessionId })
      }
    }
  }
}

function deliveryArtifact(attempt: TaskExecutionRecordStepAttempt): A2aArtifact | undefined {
  const output = attempt.output

  if (output === undefined) return undefined

  return {
    artifactId: `step-attempt-output:${attempt.id}`,
    name: 'Step attempt output',
    parts: [
      {
        data: {
          runId: attempt.runId,
          stepKey: attempt.stepKey,
          status: attempt.status,
          summary: output.summary,
          refs: output.refs
        },
        mediaType: 'application/json'
      }
    ],
    metadata: { kitman: { kind: 'step_attempt_output', stepAttemptId: attempt.id } }
  }
}

function taskArtifacts(input: A2aTaskMappingInput, stepAttempt: TaskExecutionRecordStepAttempt | undefined) {
  const delivery = stepAttempt === undefined ? undefined : deliveryArtifact(stepAttempt)

  return [
    ...(input.links ?? []).map(linkArtifact),
    ...(input.assets ?? []).filter(item => item.status !== 'deleted').map(assetArtifact),
    ...(delivery === undefined ? [] : [delivery])
  ]
}

function taskHistory(input: A2aTaskMappingInput, contextId: string) {
  return (input.threadEntries ?? []).flatMap(entry => {
    const message = threadEntryMessage(entry, contextId)

    return message === undefined ? [] : [message]
  })
}

function mapTask(input: A2aTaskMappingInput): A2aTask {
  const stepAttempt = latestStepAttempt(input.executionRecord)
  const contextId = contextIdFor(input)

  const statusInput = {
    task: input.task,
    ...(input.session === undefined ? undefined : { session: input.session }),
    ...(stepAttempt === undefined ? undefined : { stepAttempt })
  }

  const history = input.disclosure === 'redacted' ? [] : taskHistory(input, contextId)
  const artifacts = input.disclosure === 'redacted' ? [] : taskArtifacts(input, stepAttempt)

  return {
    id: input.task.id,
    contextId,
    status: taskStatusFor(statusInput),
    ...(artifacts.length === 0 ? undefined : { artifacts }),
    ...(history.length === 0 ? undefined : { history }),
    metadata: taskMetadata(input, stepAttempt)
  }
}

function mapTaskStatusUpdate(input: A2aTaskStatusUpdateMappingInput): A2aTaskStatusUpdateEvent {
  const stepAttempt = latestStepAttempt(input.executionRecord)

  const statusInput = {
    task: input.task,
    ...(input.session === undefined ? undefined : { session: input.session }),
    ...(stepAttempt === undefined ? undefined : { stepAttempt })
  }

  return {
    taskId: input.task.id,
    contextId: contextIdFor(input),
    status: taskStatusFor(statusInput),
    metadata: {
      kitman: {
        taskStatus: input.task.state.name,
        ...(stepAttempt === undefined ? undefined : { stepAttemptStatus: stepAttempt.status, runId: stepAttempt.runId })
      }
    }
  }
}

export const A2aBridgeServiceLive = Layer.effect(
  A2aBridgeService,
  Effect.succeed(
    A2aBridgeService.of({
      getPublicAgentCard: input => makeAgentCard({ requestUrl: input.requestUrl, skills: [publicSkill()] }),
      getExtendedAgentCard: (_actor, input) =>
        makeAgentCard({ requestUrl: input.requestUrl, skills: extendedSkills() }),
      mapTask: input => Effect.succeed(mapTask(input)),
      mapTaskStatusUpdate: input => Effect.succeed(mapTaskStatusUpdate(input))
    })
  )
)
