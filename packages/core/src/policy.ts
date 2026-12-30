import * as Schema from 'effect/Schema'
import { ActorType, Id, Timestamp } from './common'

/** What a level may switch off for its own Runs. */
export const PolicyName = Schema.Literals(['webSearch', 'subscriptions'])

export type PolicyName = (typeof PolicyName)['Type']

/** A policy's one value. Not set, it is allowed; there is no `allowed`, so no level can lift another's. */
export const PolicyValue = Schema.Literal('blocked')

export type PolicyValue = (typeof PolicyValue)['Type']

/** Who may block a policy, highest first; an Agent only switches it off for itself. */
export const PolicyLevels = ['workspace', 'team', 'repository', 'run', 'agent'] as const

export type PolicyLevel = (typeof PolicyLevels)[number]

/** What a person reads each level as. */
export const policyLevelNames: Readonly<Record<PolicyLevel, string>> = {
  workspace: 'the Workspace',
  team: 'the Team',
  repository: 'the repository',
  run: 'the Run',
  agent: 'the Agent'
}

/** What a Run says where a block has nothing to switch off. */
export const noWebSearchLine = ({ harness, level }: { readonly harness: string; readonly level: PolicyLevel }) =>
  `Web search is blocked by ${policyLevelNames[level]}; ${harness} has none of its own to switch off`

/** A block of a policy, named by the highest level that blocks. */
export const PolicyBlock = Schema.Struct({ level: Schema.Literals(PolicyLevels) })

export type PolicyBlock = (typeof PolicyBlock)['Type']

/** The policies blocked for a Step; one left out is allowed. */
export const BlockedPolicies = Schema.Struct({
  webSearch: Schema.optionalKey(PolicyBlock),
  subscriptions: Schema.optionalKey(PolicyBlock)
})

export type BlockedPolicies = (typeof BlockedPolicies)['Type']

/** The highest of the levels that block, or none when none does. */
export const highestBlock = (levels: readonly PolicyLevel[]): PolicyBlock | undefined => {
  const level = PolicyLevels.find(candidate => levels.includes(candidate))

  return level === undefined ? undefined : { level }
}

/** `policies` with `policy` also blocked at `level`. */
export const withPolicyBlock = (
  policies: BlockedPolicies | undefined,
  policy: PolicyName,
  level: PolicyLevel
): BlockedPolicies => {
  const already = policies?.[policy]
  const block = highestBlock([level, ...(already === undefined ? [] : [already.level])])

  return { ...policies, ...(block === undefined ? undefined : { [policy]: block }) }
}

const WorkspaceLevel = Schema.Literal('workspace')

/** The level a policy is set at through Kitman. A repository sets its own in kitman.config.ts. */
export const PolicyScope = Schema.Union([
  Schema.Struct({ level: WorkspaceLevel }),
  Schema.Struct({ teamId: Id }),
  Schema.Struct({ runId: Id })
])

export type PolicyScope = (typeof PolicyScope)['Type']

/**
 * A policy as the Workspace, the Team `teamId` or the Run `runId` blocks it. A block of a Team or Run hidden from the
 * reader has only its policy and level.
 */
export const PolicyBlockSummary = Schema.Struct({
  policy: PolicyName,
  level: Schema.Literals(['workspace', 'team', 'run']),
  teamId: Schema.optionalKey(Id),
  runId: Schema.optionalKey(Id),
  blockedByActorType: Schema.optionalKey(ActorType),
  blockedByActorId: Schema.optionalKey(Schema.String),
  blockedAt: Schema.optionalKey(Timestamp)
})

export type PolicyBlockSummary = (typeof PolicyBlockSummary)['Type']

export const PolicyBlockList = Schema.Struct({ items: Schema.Array(PolicyBlockSummary) })

export type PolicyBlockList = (typeof PolicyBlockList)['Type']

/** Names one level as a request carries it. */
export const PolicyQuery = Schema.Struct({
  level: Schema.optionalKey(WorkspaceLevel),
  teamId: Schema.optionalKey(Id),
  runId: Schema.optionalKey(Id)
})

export type PolicyQuery = (typeof PolicyQuery)['Type']
