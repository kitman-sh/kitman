import * as Schema from 'effect/Schema'
import { isDateTime } from './schema'

// A2A v1 Agent Card fields follow the official protocol definition.
// Source: https://raw.githubusercontent.com/a2aproject/A2A/main/specification/a2a.proto
export const A2aProtocolVersion = '1.0'

export const A2aDefaultInputModes = ['text/plain', 'application/json'] as const

export const A2aDefaultOutputModes = ['text/plain', 'application/json'] as const

const A2aTaskStates = [
  'TASK_STATE_UNSPECIFIED',
  'TASK_STATE_SUBMITTED',
  'TASK_STATE_WORKING',
  'TASK_STATE_COMPLETED',
  'TASK_STATE_FAILED',
  'TASK_STATE_CANCELED',
  'TASK_STATE_INPUT_REQUIRED',
  'TASK_STATE_REJECTED',
  'TASK_STATE_AUTH_REQUIRED'
] as const

const A2aRoles = ['ROLE_UNSPECIFIED', 'ROLE_USER', 'ROLE_AGENT'] as const

export const A2aTaskState = Schema.Literals(A2aTaskStates)

const A2aRole = Schema.Literals(A2aRoles)

const A2aMetadata = Schema.Record(Schema.String.check(Schema.isMinLength(1)), Schema.Unknown)

const A2aPartCommon = {
  metadata: Schema.optionalKey(A2aMetadata),
  filename: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  mediaType: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
}

const A2aTextPart = Schema.Struct({
  text: Schema.String,
  ...A2aPartCommon
})

const A2aRawPart = Schema.Struct({
  raw: Schema.String,
  ...A2aPartCommon
})

const A2aUrlPart = Schema.Struct({
  url: Schema.String.check(Schema.isMinLength(1)),
  ...A2aPartCommon
})

const A2aDataPart = Schema.Struct({
  data: Schema.Unknown,
  ...A2aPartCommon
})

const A2aPart = Schema.Union([A2aTextPart, A2aRawPart, A2aUrlPart, A2aDataPart])

export const A2aMessage = Schema.Struct({
  messageId: Schema.String.check(Schema.isMinLength(1)),
  contextId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  taskId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  role: A2aRole,
  parts: Schema.Array(A2aPart).check(Schema.isMinLength(1)),
  metadata: Schema.optionalKey(A2aMetadata),
  extensions: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(1)))),
  referenceTaskIds: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(1))))
})

export const A2aArtifact = Schema.Struct({
  artifactId: Schema.String.check(Schema.isMinLength(1)),
  name: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  description: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  parts: Schema.Array(A2aPart).check(Schema.isMinLength(1)),
  metadata: Schema.optionalKey(A2aMetadata),
  extensions: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(1))))
})

export const A2aTaskStatus = Schema.Struct({
  state: A2aTaskState,
  message: Schema.optionalKey(A2aMessage),
  timestamp: Schema.optionalKey(Schema.String.check(isDateTime))
})

export const A2aTask = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1)),
  contextId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  status: A2aTaskStatus,
  artifacts: Schema.optionalKey(Schema.Array(A2aArtifact)),
  history: Schema.optionalKey(Schema.Array(A2aMessage)),
  metadata: Schema.optionalKey(A2aMetadata)
})

export const A2aTaskStatusUpdateEvent = Schema.Struct({
  taskId: Schema.String.check(Schema.isMinLength(1)),
  contextId: Schema.String.check(Schema.isMinLength(1)),
  status: A2aTaskStatus,
  metadata: Schema.optionalKey(A2aMetadata)
})

const A2aTaskArtifactUpdateEvent = Schema.Struct({
  taskId: Schema.String.check(Schema.isMinLength(1)),
  contextId: Schema.String.check(Schema.isMinLength(1)),
  artifact: A2aArtifact,
  append: Schema.optionalKey(Schema.Boolean),
  lastChunk: Schema.optionalKey(Schema.Boolean),
  metadata: Schema.optionalKey(A2aMetadata)
})

const A2aSendMessageConfiguration = Schema.Struct({
  acceptedOutputModes: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(1)))),
  taskPushNotificationConfig: Schema.optionalKey(Schema.Unknown),
  historyLength: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  returnImmediately: Schema.optionalKey(Schema.Boolean)
})

export const A2aSendMessageRequest = Schema.Struct({
  message: A2aMessage,
  configuration: Schema.optionalKey(A2aSendMessageConfiguration),
  metadata: Schema.optionalKey(A2aMetadata)
})

const A2aSendMessageResponse = Schema.Union([Schema.Struct({ task: A2aTask }), Schema.Struct({ message: A2aMessage })])

export const A2aStreamResponse = Schema.Union([
  Schema.Struct({ task: A2aTask }),
  Schema.Struct({ message: A2aMessage }),
  Schema.Struct({ statusUpdate: A2aTaskStatusUpdateEvent }),
  Schema.Struct({ artifactUpdate: A2aTaskArtifactUpdateEvent })
])

const A2aProtocolBinding = Schema.Union([
  Schema.Literal('HTTP+JSON'),
  Schema.Literal('JSONRPC'),
  Schema.Literal('GRPC')
])

const A2aAgentInterface = Schema.Struct({
  url: Schema.String.check(Schema.isMinLength(1)),
  protocolBinding: A2aProtocolBinding,
  protocolVersion: Schema.String.check(Schema.isMinLength(1)),
  tenant: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
})

const A2aAgentProvider = Schema.Struct({
  url: Schema.String.check(Schema.isMinLength(1)),
  organization: Schema.String.check(Schema.isMinLength(1))
})

const A2aAgentExtension = Schema.Struct({
  uri: Schema.String.check(Schema.isMinLength(1)),
  description: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  required: Schema.optionalKey(Schema.Boolean),
  params: Schema.optionalKey(Schema.Record(Schema.String.check(Schema.isMinLength(1)), Schema.Unknown))
})

const A2aAgentCapabilities = Schema.Struct({
  streaming: Schema.optionalKey(Schema.Boolean),
  pushNotifications: Schema.optionalKey(Schema.Boolean),
  extensions: Schema.optionalKey(Schema.Array(A2aAgentExtension)),
  extendedAgentCard: Schema.optionalKey(Schema.Boolean)
})

const A2aStringList = Schema.Struct({
  list: Schema.Array(Schema.String)
})

export const A2aSecurityRequirement = Schema.Struct({
  schemes: Schema.Record(Schema.String.check(Schema.isMinLength(1)), A2aStringList)
})

const A2aHttpAuthSecurityScheme = Schema.Struct({
  description: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  scheme: Schema.String.check(Schema.isMinLength(1)),
  bearerFormat: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
})

export const A2aSecurityScheme = Schema.Union([
  Schema.Struct({
    httpAuthSecurityScheme: A2aHttpAuthSecurityScheme
  })
])

export const A2aAgentSkill = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1)),
  name: Schema.String.check(Schema.isMinLength(1)),
  description: Schema.String.check(Schema.isMinLength(1)),
  tags: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  examples: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(1)))),
  inputModes: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(1)))),
  outputModes: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(1)))),
  securityRequirements: Schema.optionalKey(Schema.Array(A2aSecurityRequirement))
})

const A2aAgentCardSignature = Schema.Struct({
  protected: Schema.String.check(Schema.isMinLength(1)),
  signature: Schema.String.check(Schema.isMinLength(1)),
  header: Schema.optionalKey(Schema.Record(Schema.String.check(Schema.isMinLength(1)), Schema.Unknown))
})

export const A2aAgentCard = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1)),
  description: Schema.String.check(Schema.isMinLength(1)),
  supportedInterfaces: Schema.Array(A2aAgentInterface).check(Schema.isMinLength(1)),
  provider: Schema.optionalKey(A2aAgentProvider),
  version: Schema.String.check(Schema.isMinLength(1)),
  documentationUrl: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  capabilities: A2aAgentCapabilities,
  securitySchemes: Schema.optionalKey(Schema.Record(Schema.String.check(Schema.isMinLength(1)), A2aSecurityScheme)),
  securityRequirements: Schema.optionalKey(Schema.Array(A2aSecurityRequirement)),
  defaultInputModes: Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(Schema.isMinLength(1)),
  defaultOutputModes: Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(Schema.isMinLength(1)),
  skills: Schema.Array(A2aAgentSkill),
  signatures: Schema.optionalKey(Schema.Array(A2aAgentCardSignature)),
  iconUrl: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
})

type A2aProtocolBinding = (typeof A2aProtocolBinding)['Type']

export type A2aTaskState = (typeof A2aTaskState)['Type']

type A2aRole = (typeof A2aRole)['Type']

type A2aPart = (typeof A2aPart)['Type']

export type A2aMessage = (typeof A2aMessage)['Type']

export type A2aArtifact = (typeof A2aArtifact)['Type']

export type A2aTaskStatus = (typeof A2aTaskStatus)['Type']

export type A2aTask = (typeof A2aTask)['Type']

export type A2aTaskStatusUpdateEvent = (typeof A2aTaskStatusUpdateEvent)['Type']

type A2aTaskArtifactUpdateEvent = (typeof A2aTaskArtifactUpdateEvent)['Type']

type A2aSendMessageConfiguration = (typeof A2aSendMessageConfiguration)['Type']

export type A2aSendMessageRequest = (typeof A2aSendMessageRequest)['Type']

type A2aSendMessageResponse = (typeof A2aSendMessageResponse)['Type']

export type A2aStreamResponse = (typeof A2aStreamResponse)['Type']

type A2aAgentInterface = (typeof A2aAgentInterface)['Type']

type A2aAgentProvider = (typeof A2aAgentProvider)['Type']

type A2aAgentCapabilities = (typeof A2aAgentCapabilities)['Type']

export type A2aSecurityRequirement = (typeof A2aSecurityRequirement)['Type']

export type A2aSecurityScheme = (typeof A2aSecurityScheme)['Type']

export type A2aAgentSkill = (typeof A2aAgentSkill)['Type']

export type A2aAgentCard = (typeof A2aAgentCard)['Type']
