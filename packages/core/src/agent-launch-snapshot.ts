import * as Schema from 'effect/Schema'
import { ActorType, Id, Timestamp } from './common'

const AgentLaunchSnapshotVersion = 1

const AgentLaunchSnapshotKind = Schema.Union([
  Schema.Literal('agent_environment'),
  Schema.Literal('agent_sandbox_policy')
])

const AgentEnvironmentInstaller = Schema.Struct({
  kind: Schema.Union([Schema.Literal('bun'), Schema.Literal('documented_fallback')]),
  command: Schema.String.check(Schema.isMinLength(1)),
  version: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  source: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
})

const AgentEnvironmentLaunchSnapshotContent = Schema.Struct({
  kind: Schema.Literal('agent_environment'),
  version: Schema.Literal(AgentLaunchSnapshotVersion),
  agentEnvironment: Schema.Unknown,
  installers: Schema.Array(AgentEnvironmentInstaller)
})

const AgentSandboxPolicyLaunchSnapshotContent = Schema.Struct({
  kind: Schema.Literal('agent_sandbox_policy'),
  version: Schema.Literal(AgentLaunchSnapshotVersion),
  agentSandboxPolicy: Schema.Unknown
})

export const AgentLaunchSnapshotContent = Schema.Union([
  AgentEnvironmentLaunchSnapshotContent,
  AgentSandboxPolicyLaunchSnapshotContent
])

export const AgentLaunchSnapshot = Schema.Struct({
  id: Id,
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  taskId: Id,
  kind: AgentLaunchSnapshotKind,
  version: Schema.Literal(AgentLaunchSnapshotVersion),
  content: AgentLaunchSnapshotContent,
  createdByActorType: ActorType,
  createdByActorId: Id,
  createdAt: Timestamp
})

type AgentLaunchSnapshotKind = (typeof AgentLaunchSnapshotKind)['Type']

type AgentEnvironmentInstaller = (typeof AgentEnvironmentInstaller)['Type']

type AgentEnvironmentLaunchSnapshotContent = (typeof AgentEnvironmentLaunchSnapshotContent)['Type']

type AgentSandboxPolicyLaunchSnapshotContent = (typeof AgentSandboxPolicyLaunchSnapshotContent)['Type']

export type AgentLaunchSnapshotContent = (typeof AgentLaunchSnapshotContent)['Type']

export type AgentLaunchSnapshot = (typeof AgentLaunchSnapshot)['Type']
