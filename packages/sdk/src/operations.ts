import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { generatedOpenApiOperationContracts, generatedOpenApiSchemas } from './openapi-operation-contracts.generated'

type OpenApiSchemaObject = {
  readonly [field: string]: JsonValue
}

type OpenApiTypeScriptDefinitions = {
  readonly [name: string]: string
}

export type KitmanOperationParameter = {
  readonly name: string
  readonly required: boolean
}

export type KitmanOperationApprovalPolicy =
  | { readonly mode: 'none' }
  | {
      readonly mode: 'pause'
      readonly category: 'destructive' | 'authority' | 'governance' | 'external_delivery'
      readonly reason: string
    }

export type KitmanOperationDescriptor = {
  readonly name: string
  readonly summary: string
  readonly inputSchema: OpenApiSchemaObject
  readonly outputSchema: OpenApiSchemaObject
  readonly inputTypeScript: string
  readonly outputTypeScript: string
  readonly typeScriptDefinitions: OpenApiTypeScriptDefinitions
  readonly readOnly: boolean
  readonly idempotent: boolean
  readonly destructive: boolean
  readonly approvalPolicy: KitmanOperationApprovalPolicy
  readonly tags: readonly string[]
  readonly auth: string
  readonly examples: readonly string[]
  readonly namespacePath: readonly string[]
  readonly sdk: {
    readonly method: string
    readonly parameters: readonly KitmanOperationParameter[]
  }
}

type OperationSpec = {
  readonly name: string
  readonly parameters?: readonly (string | readonly [name: string, required: boolean])[]
  readonly namespacePath?: readonly string[]
  readonly tags?: readonly string[]
  readonly summary?: string
  readonly examples?: readonly string[]
  readonly approvalPolicy?: KitmanOperationApprovalPolicy
  readonly readOnly?: boolean
  readonly idempotent?: boolean
  readonly destructive?: boolean
}

function operationTags(name: string) {
  const words = name
    .replace(/[A-Z]/g, letter => ` ${letter.toLowerCase()}`)
    .trim()
    .split(/\s+/)

  return words.slice(0, 2)
}

const generatedContracts = new Map(Object.entries(generatedOpenApiOperationContracts))

function generatedContractFor(name: string) {
  return generatedContracts.get(name)
}

/** SDK operations without a generated OpenAPI contract; `generate:code-mode-contracts` fills them in. */
export function missingGeneratedContracts() {
  return operationSpecs.flatMap(operation =>
    generatedContractFor(operation.name) === undefined ? [operation.name] : []
  )
}

function createOperationDescriptors(): readonly KitmanOperationDescriptor[] {
  return operationSpecs.map(operation => {
    const parameters = (operation.parameters ?? []).map(parameter =>
      Array.isArray(parameter) ? { name: parameter[0], required: parameter[1] } : { name: parameter, required: true }
    )

    const generatedContract = generatedContractFor(operation.name)

    const generatedInputSchema =
      generatedContract === undefined ? {} : (generatedOpenApiSchemas[generatedContract.inputSchemaId] ?? {})

    const generatedOutputSchema =
      generatedContract === undefined ? {} : (generatedOpenApiSchemas[generatedContract.outputSchemaId] ?? {})

    return {
      name: operation.name,
      summary: operation.summary ?? `Call the public Kitman SDK ${operation.name} operation.`,
      inputSchema: generatedInputSchema,
      outputSchema: generatedOutputSchema,
      inputTypeScript: operationTypeScript(generatedInputSchema),
      outputTypeScript: operationTypeScript(generatedOutputSchema),
      typeScriptDefinitions: {},
      readOnly: operation.readOnly ?? isReadOnlyOperation(operation.name),
      idempotent: operation.idempotent ?? isIdempotentOperation(operation.name),
      destructive: operation.destructive ?? isDestructiveOperation(operation.name),
      approvalPolicy: operation.approvalPolicy ?? approvalPolicyForOperation(operation.name),
      tags: operation.tags ?? operationTags(operation.name),
      auth: 'Requires an authenticated Kitman Actor. Kitman Cloud route and service authorization decide whether the operation succeeds.',
      examples: operation.examples ?? [`await kitman.${operation.namespacePath?.join('.') ?? operation.name}({ ... })`],
      namespacePath: operation.namespacePath ?? ['sdk', operation.name],
      sdk: { method: operation.name, parameters }
    }
  })
}

function operationTypeScript(schema: OpenApiSchemaObject): string {
  if (schema.type === 'object') {
    const required = new Set(
      Array.isArray(schema.required) ? schema.required.filter((item): item is string => RuntimeType.isString(item)) : []
    )

    const properties = isSchema(schema.properties) ? schema.properties : {}

    const fields = Object.entries(properties).map(
      ([key, value]) => `${key}${required.has(key) ? '' : '?'}: ${schemaTypeScript(isSchema(value) ? value : {})}`
    )

    const objectType = fields.length > 0 ? `{ ${fields.join('; ')} }` : '{ [key: string]: unknown }'

    const dependencies = dependentRequiredFields(schema).map(([field, needed]) => {
      const neededFields = needed.map(
        key => `${key}: ${schemaTypeScript(isSchema(properties[key]) ? properties[key] : {})}`
      )

      return `({ ${field}?: undefined } | { ${neededFields.join('; ')} })`
    })

    return dependencies.length > 0 ? `(${[objectType, ...dependencies].join(' & ')})` : objectType
  }

  return schemaTypeScript(schema)
}

/** A check on a Struct reaches JSON Schema as an `allOf` entry, so `dependentRequired` sits there. */
export function dependentRequiredFields(schema: OpenApiSchemaObject) {
  const parts = [schema, ...(Array.isArray(schema.allOf) ? schema.allOf.filter(isSchema) : [])]

  return parts.flatMap(part =>
    isSchema(part.dependentRequired)
      ? Object.entries(part.dependentRequired).flatMap(([field, needed]) =>
          Array.isArray(needed) ? [[field, needed.filter(RuntimeType.isString)] as const] : []
        )
      : []
  )
}

function schemaTypeScript(schema: OpenApiSchemaObject): string {
  if ('const' in schema) return JSON.stringify(schema.const)

  if (Array.isArray(schema.enum)) return schema.enum.map(value => JSON.stringify(value)).join(' | ')

  if (Array.isArray(schema.anyOf))
    return schema.anyOf.map(value => schemaTypeScript(isSchema(value) ? value : {})).join(' | ')

  if (schema.type === 'string') return 'string'

  if (schema.type === 'number' || schema.type === 'integer') return 'number'

  if (schema.type === 'boolean') return 'boolean'

  if (schema.type === 'null') return 'null'

  if (schema.type === 'array') return `${schemaTypeScript(isSchema(schema.items) ? schema.items : {})}[]`

  if (schema.type === 'object') return operationTypeScript(schema)

  return 'unknown'
}

function isSchema<ValueType>(value: ValueType): value is ValueType & OpenApiSchemaObject {
  return RuntimeType.isObject(value) && value !== null && !Array.isArray(value)
}

function isReadOnlyOperation(name: string) {
  return /^(whoami|list|get|search|render|export)/.test(name)
}

function isIdempotentOperation(name: string) {
  return (
    isReadOnlyOperation(name) ||
    /^(update|heartbeat|cancel|completeTaskAssetUpload|get|list|search|render|export)/.test(name)
  )
}

function isDestructiveOperation(name: string) {
  return /^(delete|disconnect|disable|detach|unassign|revoke|reject|deprecate|pause)/.test(name)
}

/**
 * What an operation changes, by its verb and the resource it names, so `createTeamTask` is a Task's creation, not a
 * Team's. Authority resources decide who reaches what: membership, Runner grants, credentials and Secrets.
 */
const operationParts = (name: string) => {
  const [, verb = '', resource = ''] = /^([a-z]+)(.*)$/.exec(name) ?? []

  return { verb, resource }
}

const authorityResources = new Set([
  'Workspace',
  'Team',
  'TeamMember',
  'MissionMember',
  'VisionMember',
  'PairingCode',
  'Secret',
  'NetworkHost',
  'Policy',
  'RegistryConnection',
  'RepoToken',
  'GithubConnection',
  'GitlabConnection',
  'ForgeWithToken'
])

const authorityVerbs = new Set([
  'create',
  'update',
  'join',
  'add',
  'remove',
  'block',
  'unblock',
  'mint',
  'redeem',
  'set',
  'move',
  'complete',
  'connect'
])

function approvalPolicyForOperation(name: string): KitmanOperationApprovalPolicy {
  const { verb, resource } = operationParts(name)

  if (/^(delete|disconnect|disable|detach|unassign|deprecate|pause)$/.test(verb))
    return {
      mode: 'pause',
      category: 'destructive',
      reason: 'This operation removes, disables, pauses, or deprecates durable Kitman state.'
    }

  if (authorityVerbs.has(verb) && authorityResources.has(resource))
    return {
      mode: 'pause',
      category: 'authority',
      reason: 'This operation changes authority, identity, or team/workspace access.'
    }

  if (
    /^(approve|reject|apply|activate|install)$/.test(verb) ||
    name === 'revertProposal' ||
    name === 'updateKitMarketplace' ||
    (verb === 'update' && resource === 'TeamDeliverySettings')
  )
    return {
      mode: 'pause',
      category: 'governance',
      reason: 'This operation changes governed workflow, proposal, marketplace, or automation state.'
    }

  return { mode: 'none' }
}

const operationSpecs: readonly OperationSpec[] = [
  {
    name: 'getLifecycleCapabilities',
    parameters: [],
    namespacePath: ['lifecycle', 'capabilities'],
    tags: ['lifecycle'],
    summary: 'List the supported and explicitly unsupported canonical lifecycle capabilities.'
  },
  { name: 'whoami', parameters: [['options', false]], namespacePath: ['auth', 'whoami'], tags: ['auth'] },
  {
    name: 'getMyPreferences',
    parameters: [],
    namespacePath: ['me', 'getPreferences'],
    tags: ['me'],
    readOnly: true,
    summary:
      'Read your personal preferences, including `undoWindow` (seconds to hold an undoable Inbox answer; 0 settles at once; default 5).'
  },
  {
    name: 'updateMyPreferences',
    parameters: ['input'],
    namespacePath: ['me', 'updatePreferences'],
    tags: ['me'],
    idempotent: true,
    summary: 'Update your personal preferences, such as `undoWindow` (seconds from 0 to 300; 0 settles at once).'
  },
  {
    name: 'getPushSettings',
    parameters: [],
    namespacePath: ['me', 'push', 'get'],
    tags: ['me'],
    readOnly: true,
    summary: 'Read your Web Push settings and registered devices, including each device’s `decisions` toggle.'
  },
  {
    name: 'registerPushDevice',
    parameters: ['input'],
    namespacePath: ['me', 'push', 'registerDevice'],
    tags: ['me'],
    idempotent: true,
    summary: 'Register or take over a Web Push device subscription. `decisions` defaults to `true`.'
  },
  {
    name: 'updatePushDevice',
    parameters: ['deviceId', 'input'],
    namespacePath: ['me', 'push', 'updateDevice'],
    tags: ['me'],
    idempotent: true,
    summary: 'Update a registered Web Push device’s `enabled` or `decisions` setting.'
  },
  {
    name: 'removePushDevice',
    parameters: ['deviceId'],
    namespacePath: ['me', 'push', 'removeDevice'],
    tags: ['me'],
    summary: 'Remove a registered Web Push device subscription.'
  },
  { name: 'listWorkspaces', namespacePath: ['workspaces', 'list'], tags: ['workspaces'] },
  { name: 'createWorkspace', parameters: ['input'], namespacePath: ['workspaces', 'create'], tags: ['workspaces'] },
  {
    name: 'updateWorkspace',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['workspaces', 'update'],
    tags: ['workspaces']
  },
  {
    name: 'getAgentFeedback',
    parameters: ['workspaceId'],
    namespacePath: ['workspaces', 'feedback', 'agents', 'get'],
    tags: ['workspaces'],
    summary:
      "Whether the Workspace's agents send Kitman Feedback bugs: `stored` is an owner's or admin's choice, null while unset; unset is on in Kitman's cloud and off when self-hosted."
  },
  {
    name: 'setAgentFeedback',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['workspaces', 'feedback', 'agents', 'set'],
    tags: ['workspaces'],
    idempotent: true,
    summary:
      'Turn `agentFeedbackBugs` `on` or `off`; only an owner or admin acting as a person, never an agent. Agents never send ideas.'
  },
  {
    name: 'getWorkspaceEmbedder',
    parameters: ['workspaceId'],
    namespacePath: ['workspaces', 'embedder', 'get'],
    tags: ['workspaces'],
    readOnly: true,
    idempotent: true,
    summary:
      "The Workspace's selected Runner-reported Embedder space (null for none), reported spaces with Runner routes, disclosure of source kinds and query sending, and opted-out Private Teams visible to the caller."
  },
  {
    name: 'getWorkspaceEmbedderStatus',
    parameters: ['workspaceId'],
    namespacePath: ['workspaces', 'embedder', 'status'],
    tags: ['workspaces'],
    readOnly: true,
    idempotent: true,
    summary:
      "Authorized embedding source counts per status and kind, per-kind enumeration progress, and online Runner status for the Workspace's active and backfilling Embedders."
  },
  {
    name: 'findSimilar',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['similar', 'find'],
    tags: ['search'],
    readOnly: true,
    idempotent: true,
    summary:
      'Find related work using fixed-depth RRF (k = 60) over full-text and vector rankings under caller authorization. Never returns similarity scores or distances.'
  },
  {
    name: 'recordSimilarClick',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['similar', 'recordClick'],
    tags: ['search'],
    idempotent: true,
    summary:
      "Record a click on a result returned by a `similar()` impression. Only the impression's own actor may record a click; repeated clicks on the same ref of one impression are stored once."
  },
  {
    name: 'getWorkspaceEmbedderUsage',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['workspaces', 'embedder', 'usage'],
    tags: ['workspaces'],
    readOnly: true,
    idempotent: true,
    summary:
      'Daily embedding token, request, and unreported request counts per purpose for the Workspace (optionally filtered by `options.since` as YYYY-MM-DD). Cost is always `unknown`.'
  },
  {
    name: 'getWorkspaceEmbedderFailed',
    parameters: ['workspaceId'],
    namespacePath: ['workspaces', 'embedder', 'failed'],
    tags: ['workspaces'],
    readOnly: true,
    idempotent: true,
    summary:
      "Failed embedding sources readable by the caller, grouped by source kind with each source's error. Each source is re-read through its kind's `similar()` reader."
  },
  {
    name: 'retryWorkspaceEmbedder',
    parameters: ['workspaceId', ['input', false]],
    namespacePath: ['workspaces', 'embedder', 'retry'],
    tags: ['workspaces'],
    idempotent: true,
    summary:
      'Retry failed embedding sources: omit `input.source` to retry every failed source in the Workspace (owner/admin only), or pass `input.source` to retry one readable source. Ineligible sources are removed; eligible ones become pending with a new generation.'
  },
  {
    name: 'setWorkspaceEmbedder',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['workspaces', 'embedder', 'set'],
    tags: ['workspaces'],
    idempotent: true,
    summary:
      'Select a Runner-reported Embedder space key from the Workspace catalogue, or null for none. Only Workspace owners and admins may change it; members read it.'
  },
  {
    name: 'getTeamEmbedder',
    parameters: ['workspaceId', 'teamId'],
    namespacePath: ['teams', 'embedder', 'get'],
    tags: ['teams'],
    readOnly: true,
    idempotent: true,
    summary:
      "The Team's embedder opt-out state, the Workspace's selected Embedder space, and disclosure of source kinds, query sending, and routes of Runners that may serve this Team."
  },
  {
    name: 'setTeamEmbedder',
    parameters: ['workspaceId', 'teamId', 'input'],
    namespacePath: ['teams', 'embedder', 'set'],
    tags: ['teams'],
    idempotent: true,
    summary:
      'Turn embedding opt-out on or off for a Private Team. Opting out stops new sends, deletes stored vectors and statuses, and cancels queued and leased embedding units; opting back in enqueues the Team sources.'
  },
  {
    name: 'previewFeedback',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['feedback', 'preview'],
    tags: ['workspaces'],
    summary:
      "A person's Kitman Feedback (bug or idea) exactly as it would be sent, with a previewToken that send takes; evidence only for the runIds given. A text holding a credential-shaped string is refused."
  },
  {
    name: 'sendFeedback',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['feedback', 'send'],
    tags: ['workspaces'],
    summary:
      'Send the previewed Kitman Feedback by its previewToken, unchanged; only a person sends it, and agents never send ideas.'
  },
  {
    name: 'listFeedback',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['feedback', 'list'],
    tags: ['workspaces'],
    summary:
      "This Workspace's Kitman Feedback, newest first in pages of options.limit (default 50, at most 100) continued by options.cursor from nextCursor: each one's kind, status (received, triaged, in_progress, resolved, declined), and the resolution and fix Release tag Kitman's triagers published; the payload only of the reader's own. Never the Task it was filed as or that Task's comments."
  },
  {
    name: 'draftFeedbackIdea',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['feedback', 'draftIdea'],
    tags: ['workspaces'],
    summary:
      "An agent's idea for Kitman, from its Run input.runId, kept as a draft in this Workspace: nothing leaves. Only agents draft; a person who may read that Run reads it and may send it as their own Feedback."
  },
  {
    name: 'prepareFeedbackBug',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['feedback', 'prepareBug'],
    tags: ['workspaces'],
    summary:
      "An agent's Kitman bug from the evidence of input.runIds, prepared from its Run input.runId as a draft in this Workspace holding exactly the payload a person's send carries: nothing leaves. Ask a person to send it with feedback.confirmQuestion."
  },
  {
    name: 'confirmFeedbackQuestion',
    parameters: ['workspaceId', 'draftId', 'input'],
    namespacePath: ['feedback', 'confirmQuestion'],
    tags: ['workspaces'],
    summary:
      "Asks input.to, one person who can see the preparing Run, a human-only feedback_confirm Question on that Run showing the prepared bug's exact payload, with Send and Don't send. Only their Send makes Kitman send it, once, as their own Feedback; its question.settled carries the Feedback id."
  },
  {
    name: 'listFeedbackDrafts',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['feedback', 'drafts'],
    tags: ['workspaces'],
    summary:
      "This Workspace's unsent idea drafts agents wrote, newest first in pages of options.limit (default 50, at most 100) continued by options.cursor from nextCursor: only those whose drafting Run the person may read. Agents never read drafts."
  },
  {
    name: 'editFeedbackDraft',
    parameters: ['workspaceId', 'draftId', 'input'],
    namespacePath: ['feedback', 'editDraft'],
    tags: ['workspaces'],
    idempotent: true,
    summary: "Replace an unsent idea draft's text; only a person who may read its drafting Run."
  },
  {
    name: 'discardFeedbackDraft',
    parameters: ['workspaceId', 'draftId'],
    namespacePath: ['feedback', 'discardDraft'],
    tags: ['workspaces'],
    summary: 'Discard an unsent idea draft; only a person who may read its drafting Run. Nothing is sent.'
  },
  {
    name: 'getFeedback',
    parameters: ['workspaceId', 'feedbackId'],
    namespacePath: ['feedback', 'get'],
    tags: ['workspaces'],
    summary: "One of this Workspace's Kitman Feedback, as feedback.list shows it; another Workspace's is not found."
  },
  {
    name: 'blockOnFeedback',
    parameters: ['workspaceId', 'feedbackId', 'input'],
    namespacePath: ['feedback', 'block'],
    tags: ['workspaces'],
    idempotent: true,
    summary:
      "Link input.taskId, a Task in a Mission, as a blocker of that Mission on feedbackId: one of this Workspace's Kitman Feedback, or an idea draft until it is sent; anyone who may edit the Task. Once the Feedback is resolved with a fix Release tag this control plane runs, Kitman records feedback.fixed for the Mission and completes the Task, at once when it already runs."
  },
  {
    name: 'resolveFeedback',
    parameters: ['taskId', 'input'],
    namespacePath: ['feedback', 'resolve'],
    tags: ['tasks'],
    idempotent: true,
    summary:
      "Publish how the Feedback Task taskId was resolved, with an optional fixReleaseTag, to every sender of Feedback filed as it; only a member of Kitman's configured triage Team. A completed Task's Feedback reads resolved only once this is published."
  },
  {
    name: 'sendFeedbackBug',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['feedback', 'sendBug'],
    tags: ['workspaces'],
    summary:
      "An agent's Kitman Feedback bug: structured evidence of the given failed Runs only, no text; refused while the Workspace does not let agents send Kitman Feedback."
  },
  {
    name: 'getTranscriptRetention',
    parameters: ['workspaceId'],
    namespacePath: ['workspaces', 'transcriptRetention', 'get'],
    tags: ['workspaces'],
    summary: 'How many days the Workspace keeps Transcripts; `days: null` keeps each as long as its Run.'
  },
  {
    name: 'setTranscriptRetention',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['workspaces', 'transcriptRetention', 'set'],
    tags: ['workspaces'],
    summary:
      'Keep Transcripts for `days` (a whole number, at least 1), or as long as their Runs with `days: null`; an owner or admin only.'
  },
  {
    name: 'getWorkspaceReleaseTrigger',
    parameters: ['workspaceId'],
    namespacePath: ['workspaces', 'releaseTrigger', 'get'],
    tags: ['workspaces'],
    summary:
      'When Release runs by default in the Workspace: `merge` (each merge), `milestone` (a Milestone done), `mission` (a Mission done) or `manual` (only when a person, a Schedule or a Loop starts it).'
  },
  {
    name: 'setWorkspaceReleaseTrigger',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['workspaces', 'releaseTrigger', 'set'],
    tags: ['workspaces'],
    summary:
      'Set when Release runs by default: `trigger` is `merge`, `milestone`, `mission` or `manual`; `null` goes back to `merge`. An owner or admin only.'
  },
  {
    name: 'getTeamReleaseTrigger',
    parameters: ['teamId'],
    namespacePath: ['teams', 'releaseTrigger', 'get'],
    tags: ['teams'],
    summary:
      "The Team's own release trigger (`null` inherits the Workspace's) and `resolved`, what its Runs use with the layer it came from."
  },
  {
    name: 'setTeamReleaseTrigger',
    parameters: ['teamId', 'input'],
    namespacePath: ['teams', 'releaseTrigger', 'set'],
    tags: ['teams'],
    summary:
      "Set the Team's release trigger to `merge`, `milestone`, `mission` or `manual`, or `null` to inherit the Workspace's."
  },
  {
    name: 'getMissionReleaseTrigger',
    parameters: ['workspaceId', 'missionId', ['options', false]],
    namespacePath: ['missions', 'releaseTrigger', 'get'],
    tags: ['missions'],
    summary:
      "The Mission's own release trigger (`null` inherits its Team's); with `options.teamId`, `resolved` is what that Team's Runs on it use."
  },
  {
    name: 'setMissionReleaseTrigger',
    parameters: ['workspaceId', 'missionId', 'input'],
    namespacePath: ['missions', 'releaseTrigger', 'set'],
    tags: ['missions'],
    summary:
      "Set the Mission's release trigger to `merge`, `milestone`, `mission` or `manual`, or `null` to inherit its Team's."
  },
  {
    name: 'getMissionTargetBranch',
    parameters: ['workspaceId', 'missionId'],
    namespacePath: ['missions', 'targetBranch', 'get'],
    tags: ['missions'],
    summary:
      "The branch the Mission's work merges into in each repository its Tasks work in, as `targetBranch`; `null` merges into each repository's default branch."
  },
  {
    name: 'setMissionTargetBranch',
    parameters: ['workspaceId', 'missionId', 'input'],
    namespacePath: ['missions', 'targetBranch', 'set'],
    tags: ['missions'],
    summary:
      "Set the branch the Mission's work merges into, made from each repository's default branch when missing, or `null` to clear it. Moves no open ChangeRequest."
  },
  {
    name: 'getMilestoneTargetBranch',
    parameters: ['workspaceId', 'missionId', 'milestoneId'],
    namespacePath: ['missions', 'milestoneTargetBranch', 'get'],
    tags: ['missions'],
    summary:
      "The branch the Milestone's work merges into, as `targetBranch`, made from and delivering into its Mission's; `null` takes the Mission's."
  },
  {
    name: 'setMilestoneTargetBranch',
    parameters: ['workspaceId', 'missionId', 'milestoneId', 'input'],
    namespacePath: ['missions', 'milestoneTargetBranch', 'set'],
    tags: ['missions'],
    summary:
      "Set the branch the Milestone's work merges into, made from its Mission's target branch (else the default branch) when missing, or `null` to clear it. Its Release tags it. Moves no open ChangeRequest."
  },
  {
    name: 'getTaskTargetBranch',
    parameters: ['taskId'],
    namespacePath: ['tasks', 'targetBranch', 'get'],
    tags: ['tasks'],
    summary:
      "The branch the Task's own work merges into, as `targetBranch`, over the target branches of the layers above it; `null` takes theirs."
  },
  {
    name: 'setTaskTargetBranch',
    parameters: ['taskId', 'input'],
    namespacePath: ['tasks', 'targetBranch', 'set'],
    tags: ['tasks'],
    summary:
      "Set the branch the Task's own work merges into, such as a maintenance line `release/1.x`, over the target branches of the layers above it, or `null` to clear it. It is a destination and delivers nowhere further. Moves no open ChangeRequest."
  },
  {
    name: 'getWorkspaceDeliveryTarget',
    parameters: ['workspaceId'],
    namespacePath: ['workspaces', 'deliveryTarget', 'get'],
    tags: ['workspaces'],
    summary:
      "Where delivery lands by default in the Workspace: `default_branch` (each Task to the default branch) or `epic_branch` (sub-tasks to their epic's branch, the epic to the default branch once every sub-task is done)."
  },
  {
    name: 'setWorkspaceDeliveryTarget',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['workspaces', 'deliveryTarget', 'set'],
    tags: ['workspaces'],
    summary:
      'Set where delivery lands by default: `target` is `default_branch` or `epic_branch`; `null` goes back to `default_branch`. An owner or admin only.'
  },
  {
    name: 'getTeamDeliveryTarget',
    parameters: ['teamId'],
    namespacePath: ['teams', 'deliveryTarget', 'get'],
    tags: ['teams'],
    summary:
      "The Team's own delivery target (`null` inherits the Workspace's) and `resolved`, what its Runs use with the layer it came from."
  },
  {
    name: 'setTeamDeliveryTarget',
    parameters: ['teamId', 'input'],
    namespacePath: ['teams', 'deliveryTarget', 'set'],
    tags: ['teams'],
    summary:
      "Set the Team's delivery target to `default_branch` or `epic_branch`, or `null` to inherit the Workspace's."
  },
  {
    name: 'getMissionDeliveryTarget',
    parameters: ['workspaceId', 'missionId', ['options', false]],
    namespacePath: ['missions', 'deliveryTarget', 'get'],
    tags: ['missions'],
    summary:
      "The Mission's own delivery target (`null` inherits its Team's); with `options.teamId`, `resolved` is what that Team's Runs on it use."
  },
  {
    name: 'setMissionDeliveryTarget',
    parameters: ['workspaceId', 'missionId', 'input'],
    namespacePath: ['missions', 'deliveryTarget', 'set'],
    tags: ['missions'],
    summary: "Set the Mission's delivery target to `default_branch` or `epic_branch`, or `null` to inherit its Team's."
  },
  {
    name: 'getWorkspaceModelRouting',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['workspaces', 'modelRouting'],
    tags: ['workspaces'],
    summary:
      "The Workspace's model routing policy, curated catalogue, live fleet supply, and role × domain routing preview matrix (optionally filtered by `options.domain`)."
  },
  {
    name: 'getWorkspaceSetup',
    parameters: ['workspaceId'],
    namespacePath: ['workspaces', 'setup'],
    tags: ['workspaces'],
    summary: 'What the Workspace has set up: forge, repository, your machine, teammates and a first Run.'
  },
  {
    name: 'markOnboardingSeen',
    parameters: ['workspaceId'],
    namespacePath: ['workspaces', 'onboardingSeen'],
    tags: ['workspaces'],
    summary: 'Record that you have seen onboarding in this Workspace; later sign-ins land on the Inbox.'
  },
  {
    name: 'getWorkspaceStorage',
    parameters: ['workspaceId'],
    namespacePath: ['workspaces', 'storage'],
    tags: ['workspaces'],
    summary:
      'What the Workspace stores against its quota, by Run Files, Task assets and checkpoints, its limits, and how many days it keeps Run Files after their Run settles.'
  },
  {
    name: 'setWorkspaceStorage',
    parameters: ['workspaceId', 'update'],
    namespacePath: ['workspaces', 'setStorage'],
    tags: ['workspaces'],
    summary:
      'As a Workspace owner or admin, keep Run Files `runFileRetentionDays` (1 to 3650) after their Run settles, or null for as long as their Run; answers how many files that expires.'
  },
  {
    name: 'mintPairingCode',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['workspaces', 'pairingCodes', 'mint'],
    tags: ['workspaces'],
    summary:
      'Mint a single-use Pairing Code and the one command that pairs a machine with it: as you, or with a target, as a shared Runner or an existing Runner given a new key.'
  },
  {
    name: 'getPairingCodeStatus',
    parameters: ['workspaceId', 'pairingId'],
    namespacePath: ['workspaces', 'pairingCodes', 'status'],
    tags: ['workspaces'],
    summary:
      'Whether a Pairing Code you minted is still waiting for its machine, was redeemed, or expired, and how far the machine says it is.'
  },
  {
    name: 'redeemPairingCode',
    parameters: ['input'],
    namespacePath: ['pairingCodes', 'redeem'],
    tags: ['workspaces'],
    summary:
      "Redeem a Pairing Code once: for the credentials kitman login stores, or for a targeted code, the Runner the machine's public key now holds."
  },
  {
    name: 'reportPairingProgress',
    parameters: ['input'],
    namespacePath: ['pairingCodes', 'report'],
    tags: ['workspaces'],
    summary:
      'Report the step a joining machine has reached, or why it stopped, with its Pairing Code: while the code is unexpired, and for 30 minutes after it was redeemed.'
  },
  {
    name: 'startGithubConnection',
    parameters: ['workspaceId'],
    namespacePath: ['workspaces', 'forgeConnections', 'startGithub'],
    tags: ['workspaces'],
    summary: "Start connecting GitHub.com: the Kitman GitHub App's installation page to send the person to."
  },
  {
    name: 'completeGithubConnection',
    parameters: ['input'],
    namespacePath: ['forgeConnections', 'completeGithub'],
    tags: ['workspaces'],
    summary: 'Finish connecting GitHub.com from what GitHub hands back once the Kitman GitHub App is installed.'
  },
  {
    name: 'startGitlabConnection',
    parameters: ['workspaceId'],
    namespacePath: ['workspaces', 'forgeConnections', 'startGitlab'],
    tags: ['workspaces'],
    summary: "Start connecting GitLab.com: the GitLab authorization page for Kitman's OAuth application."
  },
  {
    name: 'completeGitlabConnection',
    parameters: ['input'],
    namespacePath: ['forgeConnections', 'completeGitlab'],
    tags: ['workspaces'],
    summary: 'Finish connecting GitLab.com from the code and state GitLab hands back once the person authorizes Kitman.'
  },
  {
    name: 'connectForgeWithToken',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['workspaces', 'forgeConnections', 'connectWithToken'],
    tags: ['workspaces'],
    summary:
      'Connect Forgejo, Gitea, Gitee, Bitbucket, Azure DevOps, GitHub Enterprise Server or a self-managed GitLab with its address and an access token. Kitman checks the token against the account it belongs to and reports what that forge can do. Admins only.'
  },
  {
    name: 'listForgeRepositories',
    parameters: ['workspaceId', 'connectionId', ['page', false]],
    namespacePath: ['workspaces', 'forgeConnections', 'repositories'],
    tags: ['workspaces'],
    summary:
      'One page of the repositories a forge connection reaches, with their default branch and whether the Workspace has bound them.'
  },
  {
    name: 'listForgeGroups',
    parameters: ['workspaceId', 'connectionId'],
    namespacePath: ['workspaces', 'forgeConnections', 'groups'],
    tags: ['workspaces'],
    summary: 'The GitLab groups a forge connection reaches; choosing one binds the projects it holds. None for GitHub.'
  },
  {
    name: 'bindForgeRepositories',
    parameters: ['workspaceId', 'connectionId', 'input'],
    namespacePath: ['workspaces', 'forgeConnections', 'bindRepositories'],
    tags: ['workspaces'],
    summary:
      'Bind chosen repositories, and the projects of chosen GitLab groups, into one Team, existing or new, with their default branches and declared checks approved. People only.'
  },
  { name: 'useWorkspace', parameters: ['workspaceId'], namespacePath: ['workspaces', 'use'], tags: ['workspaces'] },
  { name: 'listTeams', parameters: ['workspaceId'], namespacePath: ['teams', 'list'], tags: ['teams'] },
  { name: 'createTeam', parameters: ['workspaceId', 'input'], namespacePath: ['teams', 'create'], tags: ['teams'] },
  { name: 'getTeam', parameters: ['workspaceId', 'teamId'], namespacePath: ['teams', 'get'], tags: ['teams'] },
  {
    name: 'updateTeam',
    parameters: ['workspaceId', 'teamId', 'input'],
    namespacePath: ['teams', 'update'],
    tags: ['teams']
  },
  { name: 'joinTeam', parameters: ['workspaceId', 'teamId'], namespacePath: ['teams', 'join'], tags: ['teams'] },
  { name: 'leaveTeam', parameters: ['workspaceId', 'teamId'], namespacePath: ['teams', 'leave'], tags: ['teams'] },
  {
    name: 'addTeamMember',
    parameters: ['workspaceId', 'teamId', 'input'],
    namespacePath: ['teams', 'addMember'],
    tags: ['teams']
  },
  {
    name: 'removeTeamMember',
    parameters: ['workspaceId', 'teamId', 'userId'],
    namespacePath: ['teams', 'removeMember'],
    tags: ['teams']
  },
  {
    name: 'addWorkflowState',
    parameters: ['workspaceId', 'teamId', 'input'],
    namespacePath: ['teams', 'addState'],
    tags: ['teams']
  },
  {
    name: 'updateWorkflowState',
    parameters: ['workspaceId', 'teamId', 'stateId', 'input'],
    namespacePath: ['teams', 'updateState'],
    tags: ['teams']
  },
  {
    name: 'reorderWorkflowStates',
    parameters: ['workspaceId', 'teamId', 'input'],
    namespacePath: ['teams', 'reorderStates'],
    tags: ['teams']
  },
  {
    name: 'deleteWorkflowState',
    parameters: ['workspaceId', 'teamId', 'stateId', 'input'],
    namespacePath: ['teams', 'deleteState'],
    tags: ['teams']
  },
  {
    name: 'setDefaultWorkflowState',
    parameters: ['workspaceId', 'teamId', 'stateId'],
    namespacePath: ['teams', 'setDefaultState'],
    tags: ['teams']
  },
  {
    name: 'setMilestoneMapping',
    parameters: ['workspaceId', 'teamId', 'mapping'],
    namespacePath: ['teams', 'setMilestoneMapping'],
    tags: ['teams']
  },
  {
    name: 'setTeamTriage',
    parameters: ['workspaceId', 'teamId', 'enabled'],
    namespacePath: ['teams', 'setTriage'],
    tags: ['teams'],
    idempotent: true,
    summary:
      "Turn a Team's Triage on, adding its triage state, or off, moving the Tasks still in Triage to the default state."
  },
  {
    name: 'setTeamTriageRotation',
    parameters: ['workspaceId', 'teamId', 'memberIds'],
    namespacePath: ['teams', 'setTriageRotation'],
    tags: ['teams'],
    idempotent: true,
    summary:
      'Set who takes triage duty in turn, each a member of the Team once. A Task entering Triage with no assignee goes to whoever is next.'
  },
  {
    name: 'listTriageRules',
    parameters: ['workspaceId', 'teamId'],
    namespacePath: ['triageRules', 'list'],
    tags: ['teams'],
    readOnly: true,
    summary: "A Team's Triage Rules in the order they run on Tasks entering its Triage."
  },
  {
    name: 'createTriageRule',
    parameters: ['workspaceId', 'teamId', 'rule'],
    namespacePath: ['triageRules', 'create'],
    tags: ['teams'],
    summary:
      "Add a Triage Rule at the end of a Team's: `match` all or any of `conditions` (creator, creatorIsMember, origin, labels, priority, team or text, each with `negate`), then `actions` (setTeam, setType, assign, addLabels, setPriority, setTeam or accept into a state), one of each kind."
  },
  {
    name: 'updateTriageRule',
    parameters: ['workspaceId', 'teamId', 'ruleId', 'rule'],
    namespacePath: ['triageRules', 'update'],
    tags: ['teams'],
    idempotent: true,
    summary: 'Replace a Triage Rule’s name, conditions and actions, keeping its place.'
  },
  {
    name: 'setTriageRuleEnabled',
    parameters: ['workspaceId', 'teamId', 'ruleId', 'enabled'],
    namespacePath: ['triageRules', 'setEnabled'],
    tags: ['teams'],
    idempotent: true,
    summary: 'Turn a Triage Rule on or off.'
  },
  {
    name: 'reorderTriageRules',
    parameters: ['workspaceId', 'teamId', 'ruleIds'],
    namespacePath: ['triageRules', 'reorder'],
    tags: ['teams'],
    idempotent: true,
    summary: "Put a Team's Triage Rules in a new order, naming each once."
  },
  {
    name: 'deleteTriageRule',
    parameters: ['workspaceId', 'teamId', 'ruleId'],
    namespacePath: ['triageRules', 'delete'],
    tags: ['teams'],
    destructive: true,
    summary: 'Delete a Triage Rule; Tasks it already changed keep their changes.'
  },
  {
    name: 'listTeamTasks',
    parameters: ['workspaceId', 'teamId', ['options', false]],
    namespacePath: ['teamTasks', 'list'],
    tags: ['tasks'],
    summary:
      "A page of a Team's Tasks for the `active` (default), `backlog` or `all` tab, or for `query`: a filter (all or any of conditions on team, state, stateCategory, assignee, creator, priority, labels, team, project, milestone, parent, type, text, created, updated, run or delivery (`released`, `unreleased`: merged and in no full version, `unknown`: merged and Kitman cannot tell, or `reverted`), each optionally negated), a grouping, an ordering and whether Triage is included. Pass `nextCursor` back as `cursor` for the next page."
  },
  {
    name: 'getTeamTaskBoard',
    parameters: ['workspaceId', 'teamId', ['options', false]],
    namespacePath: ['teamTasks', 'board'],
    tags: ['tasks'],
    readOnly: true,
    summary:
      "A Team's Tasks as a board: one column per Workflow State in category order, each in the tab's or `query`'s order."
  },
  {
    name: 'createTeamTask',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['teamTasks', 'create'],
    tags: ['tasks'],
    summary:
      "Make a Task in a Team, in the Team's default state unless `stateId` says otherwise. `promise` is one sentence that says what is true once it is done, and `outOfScope` lists the cases it does not handle. Read `skills({ name: 'scope-tasks' })` first; it says how to scope a Task, and how to file two or more related ones. A Team can refuse an agent's Task without a `promise`."
  },
  {
    name: 'getTeamTask',
    parameters: ['workspaceId', 'taskIdOrKey'],
    namespacePath: ['teamTasks', 'get'],
    tags: ['tasks'],
    summary:
      'Read a Task by its id or any key it has had; the answer carries its current key, and in `delivery` each merged ChangeRequest: the branch it merged into, the prereleases and first full version that contain it, or that it is not released, that Kitman cannot tell, or that it was reverted, and the Deploy Targets that run it.'
  },
  {
    name: 'editTeamTask',
    parameters: ['workspaceId', 'taskId', 'input'],
    namespacePath: ['teamTasks', 'edit'],
    tags: ['tasks'],
    summary:
      "Edit a Task's title, description, Acceptance Criteria, Promise or Out of scope list; an empty Promise removes it. `expectedRevision` is the revision the Task was read at: a description or Acceptance Criteria require it, so a missing one is invalid input, and any edit that passes a stale one fails with TaskChanged."
  },
  {
    name: 'changeTeamTaskState',
    parameters: ['workspaceId', 'taskId', 'input'],
    namespacePath: ['teamTasks', 'changeState'],
    tags: ['tasks'],
    summary: "Move a Task to another of its Team's states."
  },
  {
    name: 'setTeamTaskPriority',
    parameters: ['workspaceId', 'taskId', 'input'],
    namespacePath: ['teamTasks', 'setPriority'],
    tags: ['tasks']
  },
  {
    name: 'assignTeamTask',
    parameters: ['workspaceId', 'taskId', 'input'],
    namespacePath: ['teamTasks', 'assign'],
    tags: ['tasks'],
    idempotent: true,
    summary: 'Assign a Task to any Workspace member.'
  },
  {
    name: 'unassignTeamTask',
    parameters: ['workspaceId', 'taskId'],
    namespacePath: ['teamTasks', 'unassign'],
    tags: ['tasks'],
    idempotent: true
  },
  {
    name: 'setTeamTaskRepository',
    parameters: ['workspaceId', 'taskId', 'input'],
    namespacePath: ['teamTasks', 'setRepository'],
    tags: ['tasks'],
    idempotent: true,
    summary: "Name the repository a Task's work is in, or none when `repoBindingId` is left out."
  },
  {
    name: 'addTeamTaskLabels',
    parameters: ['workspaceId', 'taskId', 'input'],
    namespacePath: ['teamTasks', 'addLabels'],
    tags: ['tasks'],
    idempotent: true,
    summary: "Add the Workspace's Labels to a Task."
  },
  {
    name: 'removeTeamTaskLabels',
    parameters: ['workspaceId', 'taskId', 'input'],
    namespacePath: ['teamTasks', 'removeLabels'],
    tags: ['tasks'],
    idempotent: true,
    summary: 'Take Labels off a Task.'
  },
  {
    name: 'setTeamTaskType',
    parameters: ['workspaceId', 'taskId', 'input'],
    namespacePath: ['teamTasks', 'setType'],
    tags: ['tasks'],
    idempotent: true,
    summary: "Give a Task one of the Workspace's Task Types, which decides its Outcome and what Start run starts."
  },
  {
    name: 'setTeamTasksType',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['teamTasks', 'setTypes'],
    tags: ['tasks'],
    idempotent: true,
    summary: 'Give many Tasks the same Task Type, all or none.'
  },
  {
    name: 'listTaskTemplates',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['taskTemplates', 'list'],
    tags: ['tasks'],
    readOnly: true,
    summary:
      "List the Workspace's Task templates by name; with `teamId`, the ones New Task offers in that Team: the Workspace's and that Team's."
  },
  {
    name: 'createTaskTemplate',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['taskTemplates', 'create'],
    tags: ['tasks'],
    summary:
      'Add a Task template: a name, and optionally a Team, Task Type, Loop, body, acceptance criteria and Labels. A Loop no Team of the Workspace has deployed is refused with `loop_not_deployed`.'
  },
  {
    name: 'updateTaskTemplate',
    parameters: ['workspaceId', 'templateId', 'input'],
    namespacePath: ['taskTemplates', 'update'],
    tags: ['tasks'],
    idempotent: true,
    summary: 'Change a Task template; null clears its Team, Type or Loop. Tasks already made from it keep their fields.'
  },
  {
    name: 'deleteTaskTemplate',
    parameters: ['workspaceId', 'templateId'],
    namespacePath: ['taskTemplates', 'delete'],
    tags: ['tasks'],
    destructive: true,
    summary: 'Delete a Task template; Tasks made from it keep their fields.'
  },
  {
    name: 'listTaskTypes',
    parameters: ['workspaceId'],
    namespacePath: ['taskTypes', 'list'],
    tags: ['tasks'],
    readOnly: true,
    summary: "List the Workspace's Task Types in order, each with its Outcome, default Loop and Task count."
  },
  {
    name: 'createTaskType',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['taskTypes', 'create'],
    tags: ['tasks'],
    summary:
      'Add a Task Type with an optional Outcome and default Loop; names are unique in the Workspace ignoring case.'
  },
  {
    name: 'updateTaskType',
    parameters: ['workspaceId', 'typeId', 'input'],
    namespacePath: ['taskTypes', 'update'],
    tags: ['tasks'],
    idempotent: true,
    summary: 'Rename or recolour a Task Type, or change its Outcome or default Loop; null clears either.'
  },
  {
    name: 'setDefaultTaskType',
    parameters: ['workspaceId', 'typeId'],
    namespacePath: ['taskTypes', 'setDefault'],
    tags: ['tasks'],
    idempotent: true,
    summary: 'Make a Task Type the one new Tasks get.'
  },
  {
    name: 'removeTaskType',
    parameters: ['workspaceId', 'typeId', 'input'],
    namespacePath: ['taskTypes', 'remove'],
    tags: ['tasks'],
    destructive: true,
    summary: 'Remove a Task Type, moving its Tasks to the replacement; the default Task Type cannot be removed.'
  },
  {
    name: 'listLabels',
    parameters: ['workspaceId'],
    namespacePath: ['labels', 'list'],
    tags: ['tasks'],
    readOnly: true,
    summary: "List the Workspace's Labels, which every Team shares."
  },
  {
    name: 'createLabel',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['labels', 'create'],
    tags: ['tasks'],
    summary: 'Make a Label; names are unique in the Workspace ignoring case, and a colour is chosen when none is given.'
  },
  {
    name: 'updateLabel',
    parameters: ['workspaceId', 'labelId', 'input'],
    namespacePath: ['labels', 'update'],
    tags: ['tasks'],
    idempotent: true,
    summary: 'Rename, recolour or describe a Label; an empty description removes it.'
  },
  {
    name: 'deleteLabel',
    parameters: ['workspaceId', 'labelId'],
    namespacePath: ['labels', 'delete'],
    tags: ['tasks'],
    destructive: true,
    summary: 'Delete a Label and take it off every Task that has it.'
  },
  {
    name: 'planTeamTask',
    parameters: ['workspaceId', 'taskId', 'input'],
    namespacePath: ['teamTasks', 'plan'],
    tags: ['tasks'],
    idempotent: true,
    summary:
      "Set the Mission a Task is in: put it in one of the Workspace's Missions and one of its Milestones, or move it from another; leaving out the Mission takes it out of any."
  },
  {
    name: 'listMissions',
    parameters: ['workspaceId'],
    namespacePath: ['missions', 'list'],
    tags: ['tasks'],
    readOnly: true,
    summary: "List the Workspace's Missions with their Milestones, overall progress, health and Teams."
  },
  {
    name: 'createMission',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['missions', 'create'],
    tags: ['tasks'],
    summary: 'Make a Mission; it is planned and owned by its creator unless the input says otherwise.'
  },
  {
    name: 'getMission',
    parameters: ['workspaceId', 'missionId'],
    namespacePath: ['missions', 'get'],
    tags: ['tasks'],
    readOnly: true,
    summary:
      'Get a Mission with its Promise and gate Task, its ordered Milestones, overall progress, health and Teams, and per repository the reader may read: its target branch, the open ChangeRequest delivering it and whether that is level, behind or conflicted, its Tasks merged and not released, its Releases, its latest Release Run, and the Input Defaults its Releases take, each with its layer.'
  },
  {
    name: 'releaseMission',
    parameters: ['workspaceId', 'missionId', ['input', false]],
    namespacePath: ['missions', 'release'],
    tags: ['tasks'],
    summary:
      "Release now: start Release for the Mission by hand, as its close's When Clause, or with `milestoneId` as that Milestone's close, taking that clause's Input Defaults and shipping the Tasks whose merges are on the branch it tags. Call it with `preview: true` first, then with `confirm` set to the `plan` the preview returned: it starts only that plan. A failed Release whose tag is published is continued: the new Run deploys that tag, cutting no second version. `when` names a When Clause where several apply; `repoBindingId` releases one repository.",
    examples: [
      "const plan = await kitman.missions.release({ workspaceId: 'ws-1', missionId: 'mission-1', input: { preview: true } })",
      "await kitman.missions.release({ workspaceId: 'ws-1', missionId: 'mission-1', input: { confirm: plan.plan } })"
    ]
  },
  {
    name: 'updateMission',
    parameters: ['workspaceId', 'missionId', 'input'],
    namespacePath: ['missions', 'update'],
    tags: ['tasks'],
    idempotent: true,
    summary:
      "Change a Mission's name, description, lead, status, target date, planned version, Promise or gate Task; an empty description or Promise, or a null lead, target date, planned version, Promise or gate Task, removes it. `plannedVersion` is a full semver version with an optional leading `v`, which the mission-version Version Scheme releases; only its lead or a Workspace admin sets it, its `promise` or its `gateTaskId`, which must be a Task in the Mission. Kitman completes an active Mission with a gate Task once that Task is completed and every other Task is closed: canceled or duplicate, or completed with no merged change or with every change in a full Release. Setting such a Mission's status to completed before then is refused with MissionNotDone. A gate Task is in no Milestone: setting `gateTaskId` to a Task in one is refused with GateInMilestone. The gate Task cannot be moved into a pickup or started state, nor have a Run started on it, until every other Task is closed so, refused with GateNotReady; it becomes ready once they are, Kitman records mission.gate_ready and the lead, or else the Vision's owner, gets a Gate ready Inbox item; only the lead, the Vision's owner, a Workspace admin or an agent of a Run one of them owns may then start it."
  },
  {
    name: 'ensureMissionGate',
    parameters: ['workspaceId', 'missionId', 'input'],
    namespacePath: ['missions', 'gate', 'ensure'],
    tags: ['tasks'],
    idempotent: true,
    summary:
      'Keep a Mission\'s one gate Task: with none, make it in Backlog, in no Milestone, titled "Gate: <Mission name>" with the Mission\'s Promise, or adopt `fromTaskId`, a Backlog or Triage Task of the Mission in no Milestone, and set it as the gate; then append each criterion it lacks, with "The Mission\'s Promise holds: <Promise>", and relate each of `blockerTaskIds` as blocking it. Anyone who may make Tasks in the Mission may call it. Refused with MissionHasNoPromise for a Mission with no Promise, GateInProgress once the gate has left Backlog and Triage (its lead moves it back to add work), GateUnreadable when the gate is in a Team the caller cannot read, GateAdoptionRefused for a `fromTaskId` it cannot adopt, and GateCycle for a blocker the gate already blocks.'
  },
  {
    name: 'deleteMission',
    parameters: ['workspaceId', 'missionId'],
    namespacePath: ['missions', 'delete'],
    tags: ['tasks'],
    destructive: true,
    summary: 'Delete a Mission and take its Tasks out of it.'
  },
  {
    name: 'getMissionProgress',
    parameters: ['workspaceId', 'missionId'],
    namespacePath: ['missions', 'progress'],
    tags: ['tasks'],
    readOnly: true,
    summary:
      "Read a Mission's progress, completed over all Tasks without canceled and duplicate ones, overall, per Milestone and per Team."
  },
  {
    name: 'listMissionTasks',
    parameters: ['workspaceId', 'missionId'],
    namespacePath: ['missions', 'tasks'],
    tags: ['tasks'],
    readOnly: true,
    summary: "List a Mission's Tasks across Teams."
  },
  {
    name: 'listMissionUpdates',
    parameters: ['workspaceId', 'missionId'],
    namespacePath: ['missions', 'updates', 'list'],
    tags: ['tasks'],
    readOnly: true,
    summary: "List a Mission's Updates, newest first; the newest one's health is the Mission's."
  },
  {
    name: 'postMissionUpdate',
    parameters: ['workspaceId', 'missionId', 'input'],
    namespacePath: ['missions', 'postUpdate'],
    tags: ['tasks'],
    summary:
      'Post a Mission Update: a health of on_track, at_risk or off_track and a note. People only: an agent may draft an Update for a person to post, never post one. Nobody is notified.'
  },
  {
    name: 'getMissionAutoPost',
    parameters: ['workspaceId', 'missionId'],
    namespacePath: ['missions', 'updates', 'autopostStatus'],
    tags: ['tasks'],
    readOnly: true,
    summary: "Whether the Mission's PM posts its Updates without approval, and who allowed it."
  },
  {
    name: 'setMissionAutoPost',
    parameters: ['workspaceId', 'missionId', 'input'],
    namespacePath: ['missions', 'updates', 'autopost'],
    tags: ['tasks'],
    idempotent: true,
    summary:
      "Let the Mission's current PM Runs post their Updates without approval ({ on: true }), or make them wait for approval again ({ on: false }). Its lead or a Workspace admin who can see it, in person; an agent is refused with PeopleOnly. The grant lapses when the lead changes."
  },
  {
    name: 'getMissionDeliveryGrant',
    parameters: ['workspaceId', 'missionId'],
    namespacePath: ['missions', 'deliveryGrant', 'get'],
    tags: ['tasks'],
    readOnly: true,
    summary:
      "How far the Mission's PM may deliver its work without asking (merge, tag or deploy), on which Deploy targets, until when, and who allowed it. It bounds Kitman's own merge, tag publish and deploy command steps, not external CI pipelines a merge or tag push triggers."
  },
  {
    name: 'setMissionDeliveryGrant',
    parameters: ['workspaceId', 'missionId', 'input'],
    namespacePath: ['missions', 'deliveryGrant', 'set'],
    tags: ['tasks'],
    idempotent: true,
    summary:
      "Let the Mission's PM deliver its work without asking up to `ceiling` (merge, tag or deploy, which names `deployTargets`), until `expiresAt` when given, replacing the grant it has. For its lead or a Workspace admin who can see it, in person or through their own agent, which sends personsWords. The grant ends with the Mission and when its lead changes. It bounds Kitman's own merge, tag publish and deploy command steps, not external CI pipelines a merge or tag push triggers."
  },
  {
    name: 'revokeMissionDeliveryGrant',
    parameters: ['workspaceId', 'missionId', ['input', false]],
    namespacePath: ['missions', 'deliveryGrant', 'revoke'],
    tags: ['tasks'],
    idempotent: true,
    summary:
      "End the Mission's delivery grant, keeping its history. For its lead or a Workspace admin who can see it, in person or through their own agent, which sends personsWords."
  },
  {
    name: 'listMissionDeliveryGrantActs',
    parameters: ['workspaceId', 'missionId', 'options'],
    namespacePath: ['missions', 'deliveryGrant', 'acts'],
    tags: ['tasks'],
    readOnly: true,
    summary:
      "The merges, tags and deploys done or refused under the Mission's past and active delivery grants, newest first in pages of options.limit (default 50, at most 200) continued by options.cursor from nextCursor."
  },
  {
    name: 'listMissionDrafts',
    parameters: ['workspaceId', 'missionId'],
    namespacePath: ['missions', 'drafts'],
    tags: ['tasks'],
    readOnly: true,
    summary: "List the caller's own draft Updates on a Mission, which the Mission Update Loop wrote for them."
  },
  {
    name: 'getMissionDraftDecision',
    parameters: ['workspaceId', 'missionId', 'draftId'],
    namespacePath: ['missions', 'draftDecision'],
    tags: ['tasks'],
    readOnly: true,
    summary: 'Read a draft Mission Update waiting on approval in the decision schema.'
  },
  {
    name: 'postMissionDraft',
    parameters: ['workspaceId', 'missionId', 'draftId', 'input'],
    namespacePath: ['missions', 'postDraft'],
    tags: ['tasks'],
    summary:
      "Post the caller's draft Update with the health and note they settled on; it becomes the Mission's latest Update. Its owner only, in person: an agent is refused."
  },
  {
    name: 'discardMissionDraft',
    parameters: ['workspaceId', 'missionId', 'draftId'],
    namespacePath: ['missions', 'discardDraft'],
    tags: ['tasks'],
    summary: "Discard the caller's draft Update. Its owner only, in person."
  },
  {
    name: 'createMilestone',
    parameters: ['workspaceId', 'missionId', 'input'],
    namespacePath: ['missions', 'addMilestone'],
    tags: ['tasks'],
    summary: "Add a Milestone at the end of a Mission's Milestones."
  },
  {
    name: 'updateMilestone',
    parameters: ['workspaceId', 'missionId', 'milestoneId', 'input'],
    namespacePath: ['missions', 'updateMilestone'],
    tags: ['tasks'],
    idempotent: true,
    summary: 'Rename a Milestone or change its target date; a null target date removes it.'
  },
  {
    name: 'reorderMilestones',
    parameters: ['workspaceId', 'missionId', 'input'],
    namespacePath: ['missions', 'reorderMilestones'],
    tags: ['tasks'],
    idempotent: true,
    summary: "Put a Mission's Milestones in a new order; any left out follow in the order they had."
  },
  {
    name: 'deleteMilestone',
    parameters: ['workspaceId', 'missionId', 'milestoneId'],
    namespacePath: ['missions', 'deleteMilestone'],
    tags: ['tasks'],
    destructive: true,
    summary: 'Delete a Milestone and take its Tasks out of it; they stay in the Mission.'
  },
  {
    name: 'listVisions',
    parameters: ['workspaceId'],
    namespacePath: ['visions', 'list'],
    tags: ['tasks'],
    readOnly: true,
    summary:
      "List the Workspace's Visions with their Missions, progress weighted by each Mission's Task count, and how many Missions are in each health."
  },
  {
    name: 'createVision',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['visions', 'create'],
    tags: ['tasks'],
    summary:
      'Make a Vision, a goal that groups Missions; it is planned and owned by its creator unless the input says otherwise.'
  },
  {
    name: 'getVision',
    parameters: ['workspaceId', 'visionId'],
    namespacePath: ['visions', 'get'],
    tags: ['tasks'],
    readOnly: true,
    summary: 'Get a Vision with its Missions, rolled-up progress and Mission health counts.'
  },
  {
    name: 'updateVision',
    parameters: ['workspaceId', 'visionId', 'input'],
    namespacePath: ['visions', 'update'],
    tags: ['tasks'],
    idempotent: true,
    summary:
      "Change a Vision's name, description, owner, status or target date; an empty description, or a null owner or target date, removes it."
  },
  {
    name: 'deleteVision',
    parameters: ['workspaceId', 'visionId'],
    namespacePath: ['visions', 'delete'],
    tags: ['tasks'],
    destructive: true,
    summary: 'Delete a Vision; the Missions it grouped stay.'
  },
  {
    name: 'linkVisionMission',
    parameters: ['workspaceId', 'visionId', 'missionId'],
    namespacePath: ['visions', 'linkMission'],
    tags: ['tasks'],
    idempotent: true,
    summary: 'Make a Vision the one a Mission serves, replacing any other it served. Linking it again changes nothing.'
  },
  {
    name: 'unlinkVisionMission',
    parameters: ['workspaceId', 'visionId', 'missionId'],
    namespacePath: ['visions', 'unlinkMission'],
    tags: ['tasks'],
    idempotent: true,
    summary: 'Take a Mission out of a Vision; it then serves none.'
  },
  {
    name: 'showVisionPm',
    parameters: ['workspaceId', 'visionId', 'options'],
    namespacePath: ['visions', 'pm', 'show'],
    tags: ['tasks'],
    readOnly: true,
    summary:
      "Show a Vision's PM: off, running or paused and its Run; its actions as typed facts with the names in them, newest first, paged with a cursor; and its token spend, total and per Task released while a PM was on, over the Missions you can see."
  },
  {
    name: 'showMissionPm',
    parameters: ['workspaceId', 'missionId', 'options'],
    namespacePath: ['missions', 'pm', 'show'],
    tags: ['tasks'],
    readOnly: true,
    summary:
      "Show a Mission's PM: off, running or paused and its Run; its actions as typed facts with the names in them, newest first, from the Child Runs that drove it; and its token spend, total and per Task released into it while a PM was on."
  },
  {
    name: 'listMissionActivity',
    parameters: ['workspaceId', 'missionId', 'options'],
    namespacePath: ['missions', 'activity'],
    tags: ['tasks'],
    readOnly: true,
    summary:
      'List the Events about a Mission you can see, newest first, paged with a cursor: each with its type, its data and the name of each id in that data.'
  },
  {
    name: 'startVisionPm',
    parameters: ['workspaceId', 'visionId', 'input'],
    namespacePath: ['visions', 'pm', 'start'],
    tags: ['tasks'],
    idempotent: false,
    summary:
      "Turn on a Vision's PM: one PM Run you own drives each of its active Missions as a Child Run. For its owner or a Workspace admin, in person or through their own agent, which sends personsWords; a retry with the same idempotencyKey returns the same Run. Refused with PmAlreadyOn naming the PM Run it has."
  },
  {
    name: 'requestVisionPmProposals',
    parameters: ['workspaceId', 'visionId', ['input', false]],
    namespacePath: ['visions', 'pm', 'shape'],
    tags: ['tasks'],
    idempotent: false,
    summary:
      "Ask a Vision's PM to shape: it proposes, ranked, the Missions it judges serve the Vision's measures, now or once it resumes. For its owner or a Workspace admin, in person or through their own agent, which sends personsWords; refused with PmNotAllowed for anyone else."
  },
  {
    name: 'stopVisionPm',
    parameters: ['workspaceId', 'visionId', ['input', false]],
    namespacePath: ['visions', 'pm', 'stop'],
    tags: ['tasks'],
    idempotent: false,
    summary:
      "Turn off a Vision's PM: cancels its PM Run and the Child Runs driving its Missions, as abandoned. For its owner or a Workspace admin, in person or through their own agent, which sends personsWords."
  },
  {
    name: 'startMissionPm',
    parameters: ['workspaceId', 'missionId', 'input'],
    namespacePath: ['missions', 'pm', 'start'],
    tags: ['tasks'],
    idempotent: false,
    summary:
      'Turn on the PM of a Mission that serves no Vision: one PM Run you own drives it as a Child Run. For its lead or a Workspace admin, in person or through their own agent, which sends personsWords. Refused with PmMissionInVision for a Mission in a Vision.'
  },
  {
    name: 'stopMissionPm',
    parameters: ['workspaceId', 'missionId', ['input', false]],
    namespacePath: ['missions', 'pm', 'stop'],
    tags: ['tasks'],
    idempotent: false,
    summary:
      "Turn off a Mission's own PM: cancels its PM Run and its Child Run, as abandoned. For its lead or a Workspace admin, in person or through their own agent, which sends personsWords."
  },
  {
    name: 'addMissionMember',
    parameters: ['workspaceId', 'missionId', 'input'],
    namespacePath: ['missions', 'addMember'],
    tags: ['tasks'],
    idempotent: true,
    summary: 'Invite a Workspace member to a Mission; a private Mission shows only to its members.'
  },
  {
    name: 'removeMissionMember',
    parameters: ['workspaceId', 'missionId', 'userId'],
    namespacePath: ['missions', 'removeMember'],
    tags: ['tasks'],
    idempotent: true,
    summary: 'Take a member out of a Mission; a private Mission keeps its last member.'
  },
  {
    name: 'addVisionMember',
    parameters: ['workspaceId', 'visionId', 'input'],
    namespacePath: ['visions', 'addMember'],
    tags: ['tasks'],
    idempotent: true,
    summary: 'Invite a Workspace member to a Vision; a private Vision shows only to its members.'
  },
  {
    name: 'removeVisionMember',
    parameters: ['workspaceId', 'visionId', 'userId'],
    namespacePath: ['visions', 'removeMember'],
    tags: ['tasks'],
    idempotent: true,
    summary: 'Take a member out of a Vision; a private Vision keeps its last member.'
  },
  {
    name: 'listVisionMeasures',
    parameters: ['workspaceId', 'visionId'],
    namespacePath: ['visions', 'measures', 'list'],
    tags: ['tasks'],
    readOnly: true,
    summary:
      "List a Vision's measures, each with its latest value, target, direction and values since the Vision first became active."
  },
  {
    name: 'addVisionMeasure',
    parameters: ['workspaceId', 'visionId', 'input'],
    namespacePath: ['visions', 'measures', 'add'],
    tags: ['tasks'],
    summary:
      "Add a measure to a Vision: a name unique within it, a unit, a direction (up or down is better), a target, an optional baseline and a source, recorded unless a catalog key. The Vision's owner or a Workspace admin only, in person or through their own agent, which sends personsWords."
  },
  {
    name: 'updateVisionMeasure',
    parameters: ['workspaceId', 'visionId', 'measureId', 'input'],
    namespacePath: ['visions', 'measures', 'update'],
    tags: ['tasks'],
    idempotent: true,
    summary:
      "Change a measure's name, unit, direction, target or baseline; a null baseline removes it. The Vision's owner or a Workspace admin only, in person or through their own agent, which sends personsWords."
  },
  {
    name: 'deleteVisionMeasure',
    parameters: ['workspaceId', 'visionId', 'measureId', ['input', false]],
    namespacePath: ['visions', 'measures', 'remove'],
    tags: ['tasks'],
    destructive: true,
    summary:
      "Remove a measure and its values from a Vision. The Vision's owner or a Workspace admin only, in person or through their own agent, which sends personsWords."
  },
  {
    name: 'recordVisionMeasure',
    parameters: ['workspaceId', 'visionId', 'measureId', 'input'],
    namespacePath: ['visions', 'measures', 'record'],
    tags: ['tasks'],
    summary:
      'Record a value of a recorded measure as at a time no later than now, now when left out. A value that becomes the newest and differs from the one before it records vision.measure_moved, toward or away from the target.'
  },
  {
    name: 'reorderTeamTask',
    parameters: ['workspaceId', 'taskId', 'input'],
    namespacePath: ['teamTasks', 'reorder'],
    tags: ['tasks'],
    summary: 'Place a Task between two Tasks of its Team.'
  },
  {
    name: 'searchTeamTasks',
    parameters: ['workspaceId', 'query'],
    namespacePath: ['teamTasks', 'search'],
    tags: ['tasks'],
    readOnly: true,
    summary:
      "Find the Workspace's Tasks by the start of any key they have had, or by text in the title, latest change first."
  },
  {
    name: 'setTeamTaskParent',
    parameters: ['workspaceId', 'taskId', 'input'],
    namespacePath: ['teamTasks', 'setParent'],
    tags: ['tasks'],
    idempotent: true,
    summary:
      'Make a Task a sub-task of any Task in the Workspace, or of none; a parent that would put the Task under itself is refused.'
  },
  {
    name: 'listTeamTaskSubTasks',
    parameters: ['workspaceId', 'taskId'],
    namespacePath: ['teamTasks', 'subTasks'],
    tags: ['tasks'],
    readOnly: true,
    summary: "A Task's sub-tasks in any Team, with how many of those not canceled or duplicate are completed."
  },
  {
    name: 'listTeamTaskRelations',
    parameters: ['workspaceId', 'taskId'],
    namespacePath: ['teamTasks', 'relations', 'list'],
    tags: ['tasks'],
    readOnly: true,
    summary: "A Task's parent and its Relations (blocks, related, duplicate) either way round, oldest first."
  },
  {
    name: 'addTeamTaskRelation',
    parameters: ['workspaceId', 'taskId', 'input'],
    namespacePath: ['teamTasks', 'relations', 'add'],
    tags: ['tasks'],
    summary:
      'Relate a Task to another in any Team: it blocks it, is related to it, or duplicates it. A Relation to itself, a repeated one, or a blocks cycle is refused.'
  },
  {
    name: 'removeTeamTaskRelation',
    parameters: ['workspaceId', 'taskId', 'relationId'],
    namespacePath: ['teamTasks', 'relations', 'remove'],
    tags: ['tasks'],
    destructive: true,
    summary: "Remove one of a Task's Relations, recording it on both Tasks."
  },
  {
    name: 'listTaskRelationSuggestions',
    parameters: ['workspaceId', 'taskId', ['options', false]],
    namespacePath: ['teamTasks', 'suggestions', 'list'],
    tags: ['tasks'],
    readOnly: true,
    summary:
      'List "Possibly the same work" candidates for a Task, combining similar Tasks and open judge suggestions (excluding accepted/dismissed rows), re-reading both Tasks under the caller.'
  },
  {
    name: 'acceptTaskRelationSuggestion',
    parameters: ['workspaceId', 'taskId', 'candidateTaskId', 'input'],
    namespacePath: ['teamTasks', 'suggestions', 'accept'],
    tags: ['tasks'],
    summary:
      'Accept a relation suggestion by adding a `duplicate` or `related` Relation without changing either Task state, and mark the suggestion accepted. Autonomous Steps are refused.'
  },
  {
    name: 'dismissTaskRelationSuggestion',
    parameters: ['workspaceId', 'taskId', 'candidateTaskId', ['input', false]],
    namespacePath: ['teamTasks', 'suggestions', 'dismiss'],
    tags: ['tasks'],
    summary:
      'Dismiss a relation suggestion so it is not shown again and judge reruns leave it dismissed. Autonomous Steps are refused.'
  },
  {
    name: 'listSavedViews',
    parameters: ['workspaceId'],
    namespacePath: ['savedViews', 'list'],
    tags: ['tasks'],
    readOnly: true,
    summary:
      "The Saved Views I can see: my personal ones, every Team's, and the Workspace's. `starredAt` marks the ones I starred."
  },
  {
    name: 'createSavedView',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['savedViews', 'create'],
    tags: ['tasks'],
    summary:
      'Save a query as a view: `personal` (mine), `team` (with `teamId`) or `workspace`. The query is the one `teamTasks.list` takes.'
  },
  {
    name: 'getSavedView',
    parameters: ['workspaceId', 'viewId'],
    namespacePath: ['savedViews', 'get'],
    tags: ['tasks'],
    readOnly: true,
    summary: 'A Saved View with its query.'
  },
  {
    name: 'updateSavedView',
    parameters: ['workspaceId', 'viewId', 'input'],
    namespacePath: ['savedViews', 'update'],
    tags: ['tasks'],
    idempotent: true,
    summary: "Rename a Saved View or change its query; a personal view only by its owner, anyone's otherwise."
  },
  {
    name: 'starSavedView',
    parameters: ['workspaceId', 'viewId', 'starred'],
    namespacePath: ['savedViews', 'star'],
    tags: ['tasks'],
    idempotent: true,
    summary:
      'Star (`true`) or unstar (`false`) a Saved View for me alone. My starred views are my Favourites; `starredAt` on a view says when I starred it.'
  },
  {
    name: 'deleteSavedView',
    parameters: ['workspaceId', 'viewId'],
    namespacePath: ['savedViews', 'delete'],
    tags: ['tasks'],
    destructive: true,
    summary: 'Delete a Saved View; its Tasks are untouched.'
  },
  {
    name: 'runSavedView',
    parameters: ['workspaceId', 'viewId', ['options', false]],
    namespacePath: ['savedViews', 'run'],
    tags: ['tasks'],
    readOnly: true,
    summary: "A page of the Workspace's Tasks matching a Saved View's query; pass `nextCursor` back as `cursor`."
  },
  {
    name: 'listTriage',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['teamTasks', 'triage', 'list'],
    tags: ['tasks'],
    readOnly: true,
    summary:
      'The Triage Tasks of one Team (`teamId`) or of every Team I am in, oldest first, each with `triageReason`: why it is there. Snoozed Tasks are left out unless `includeSnoozed`.'
  },
  {
    name: 'acceptTriageTask',
    parameters: ['workspaceId', 'taskId', ['input', false]],
    namespacePath: ['teamTasks', 'triage', 'accept'],
    tags: ['tasks'],
    summary: "Accept a Triage Task into a state of its Team, the Team's default state when `stateId` is left out."
  },
  {
    name: 'declineTriageTask',
    parameters: ['workspaceId', 'taskId', ['input', false]],
    namespacePath: ['teamTasks', 'triage', 'decline'],
    tags: ['tasks'],
    summary:
      "Decline a Triage Task into its Team's first canceled state; a `reason` is recorded in its history and posted as a comment."
  },
  {
    name: 'snoozeTriageTask',
    parameters: ['workspaceId', 'taskId', 'input'],
    namespacePath: ['teamTasks', 'triage', 'snooze'],
    tags: ['tasks'],
    summary:
      'Hide a Triage Task from Triage until `until` (an ISO time); a comment, edit, Label or assignee change wakes it sooner.'
  },
  {
    name: 'unsnoozeTriageTask',
    parameters: ['workspaceId', 'taskId'],
    namespacePath: ['teamTasks', 'triage', 'unsnooze'],
    tags: ['tasks'],
    idempotent: true,
    summary: "End a Task's snooze."
  },
  {
    name: 'previewTeamTaskMove',
    parameters: ['workspaceId', 'taskId', 'input'],
    namespacePath: ['teamTasks', 'previewMove'],
    tags: ['tasks'],
    readOnly: true,
    summary:
      'The key and state moving a Task to Team `teamId` would give it, and whether that is Triage, without moving it.'
  },
  {
    name: 'moveTeamTask',
    parameters: ['workspaceId', 'taskId', 'input'],
    namespacePath: ['teamTasks', 'move'],
    tags: ['tasks'],
    summary:
      "Move a Task to Team `teamId`: it gets that Team's next key, and its old keys keep resolving. It goes to the Team's first state of its category, else its default state, or to Triage when an open Task is moved by someone outside the Team."
  },
  {
    name: 'batchTeamTasks',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['teamTasks', 'batch'],
    tags: ['tasks'],
    summary:
      'Apply one `command` to every Task in `taskIds`, all or none: changeState, setPriority, setType, assign (no `assigneeId` unassigns), addLabels, removeLabels, setTeam (no `teamId` clears it), moveToTeam or setMission (no `missionId` takes it out of its Mission, and one it is in keeps its Milestone). A refusal names the Task and its error.'
  },
  {
    name: 'markTeamTaskDuplicate',
    parameters: ['workspaceId', 'taskId', 'input'],
    namespacePath: ['teamTasks', 'markDuplicate'],
    tags: ['tasks'],
    summary: "Mark a Task a duplicate of the canonical one: relate them and move it to its Team's duplicate state."
  },
  {
    name: 'getTeamTaskHistory',
    parameters: ['workspaceId', 'taskId'],
    namespacePath: ['teamTasks', 'history'],
    tags: ['tasks'],
    summary: "A Task's history: every change, who made it and why, oldest first."
  },
  {
    name: 'reactToTaskThreadEntry',
    parameters: ['workspaceId', 'taskId', 'entryId', 'input'],
    namespacePath: ['teamTasks', 'react'],
    tags: ['tasks'],
    idempotent: true,
    summary:
      'Add (`reacted: true`) or remove (`false`) my reaction to a thread entry; one of each reaction per person, and nobody is notified.'
  },
  {
    name: 'listMyAssignedTasks',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['myTasks', 'assigned'],
    tags: ['tasks'],
    summary:
      'My tasks: the Tasks assigned to the person asking, open ones first and each latest change first; pass `nextCursor` back as `cursor` for the next page.'
  },
  {
    name: 'listMyCreatedTasks',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['myTasks', 'created'],
    tags: ['tasks'],
    summary:
      'My tasks: the Tasks the person asking made, open ones first and each latest change first; pass `nextCursor` back as `cursor` for the next page.'
  },
  {
    name: 'listMySubscribedTasks',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['myTasks', 'subscribed'],
    tags: ['tasks'],
    summary:
      'My tasks: the Tasks the person asking follows, open ones first and each latest change first; pass `nextCursor` back as `cursor` for the next page.'
  },
  {
    name: 'listSecrets',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['secrets', 'list'],
    tags: ['secrets'],
    summary:
      "The Workspace's Secrets, or one Team's with options.teamId: name, scope, who set each and when. Values are never returned."
  },
  {
    name: 'setSecret',
    parameters: ['workspaceId', 'name', 'input'],
    namespacePath: ['secrets', 'set'],
    tags: ['secrets'],
    summary:
      "Sets or replaces a Secret's value for a Team (input.teamId) or the Workspace. Any member may set a Team's; the Workspace's take an owner or admin. With input.deployTarget it is one Deploy Target's alone: it takes an owner or admin, and reaches only the target's own deploys, once a person approved their deploy files. Audited without the value."
  },
  {
    name: 'deleteSecret',
    parameters: ['workspaceId', 'name', ['options', false]],
    namespacePath: ['secrets', 'delete'],
    tags: ['secrets'],
    summary:
      "Deletes a Team's Secret (options.teamId) or the Workspace's; the one set for a Deploy Target with options.deployTarget. Audited."
  },
  {
    name: 'listNetworkHosts',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['networkHosts', 'list'],
    tags: ['network-hosts'],
    summary:
      "The hosts the Workspace and its Teams let their agent Steps and checks reach besides Kitman's defaults (effect allow), and those they block (effect block); or only those of the Workspace itself (options.level 'workspace') or options.teamId, and of options.effect. A Run's (options.runId) are listed only by its id, and stay listed once it settles. A repository names its own in its kitman.config.ts."
  },
  {
    name: 'addNetworkHost',
    parameters: ['workspaceId', 'host', 'scope'],
    namespacePath: ['networkHosts', 'add'],
    tags: ['network-hosts'],
    summary:
      "Lets the Workspace's (scope.level 'workspace'), a Team's (scope.teamId) or one Run's (scope.runId) agent Steps and checks reach a host: `example.com`, `example.com:8443` or `*.example.com`. With scope.effect 'block' it blocks the host for them instead, and nothing below can open it; a Run cannot block. A Run's host reaches its Child Runs too and ends when it settles, until it is resumed. Never opens the network. Only a person may, never an agent; the Workspace's takes an owner or admin, and a Run's a person who may answer its Questions. Audited."
  },
  {
    name: 'removeNetworkHost',
    parameters: ['workspaceId', 'host', 'scope'],
    namespacePath: ['networkHosts', 'remove'],
    tags: ['network-hosts'],
    summary:
      "Takes an allowed host away from the Workspace (scope.level 'workspace'), a Team (scope.teamId) or a Run (scope.runId), or with scope.effect 'block' lifts its block. Only a person may, never an agent. Audited."
  },
  {
    name: 'listPolicies',
    parameters: ['workspaceId', 'scope'],
    namespacePath: ['policies', 'list'],
    tags: ['policies'],
    summary:
      "Each level that blocks a policy, `webSearch` or `subscriptions`, for the Workspace (scope.level 'workspace'), a Team (scope.teamId) or a Run (scope.runId): its own block and those above it, highest first. A policy no level blocks is allowed. A repository blocks its own in its kitman.config.ts, which this does not list."
  },
  {
    name: 'blockPolicy',
    parameters: ['workspaceId', 'policy', 'scope'],
    namespacePath: ['policies', 'block'],
    tags: ['policies'],
    summary:
      "Blocks a policy, `webSearch` or `subscriptions` (logins other than an API key), for the Runs of the Workspace (scope.level 'workspace'), a Team (scope.teamId) or a Run (scope.runId), from each one's next Step on. No level below can lift it. Only a person may, never an agent; the Workspace's takes an owner or admin, a Run's who may answer its Questions. Audited."
  },
  {
    name: 'unblockPolicy',
    parameters: ['workspaceId', 'policy', 'scope'],
    namespacePath: ['policies', 'unblock'],
    tags: ['policies'],
    summary:
      "Lifts the block the Workspace (scope.level 'workspace'), a Team (scope.teamId) or a Run (scope.runId) set itself, and no other level's. Only a person may, never an agent. Audited."
  },
  {
    name: 'listRegistryConnections',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['registryConnections', 'list'],
    tags: ['registry-connections'],
    summary:
      "The Workspace's Registry Connections, or one Team's with options.teamId: name, host, path prefix, user name, who set each and when. Credentials are never returned."
  },
  {
    name: 'addRegistryConnection',
    parameters: ['workspaceId', 'name', 'input'],
    namespacePath: ['registryConnections', 'add'],
    tags: ['registry-connections'],
    summary:
      "Adds or replaces a push credential for one container registry, for a Team (input.teamId) or the Workspace, once the registry lets it push to input.repository, or else to input.pathPrefix. A Team's takes a member of the Team or an owner or admin; the Workspace's an owner or admin. Audited without the credential."
  },
  {
    name: 'removeRegistryConnection',
    parameters: ['workspaceId', 'name', ['options', false]],
    namespacePath: ['registryConnections', 'remove'],
    tags: ['registry-connections'],
    summary: "Removes a Team's Registry Connection (options.teamId) or the Workspace's. Audited."
  },
  {
    name: 'listClaims',
    parameters: ['workspaceId'],
    namespacePath: ['claims', 'list'],
    tags: ['claims'],
    summary:
      "The Workspace's held resources: the Run holding each, whether it kept it after failing and why, the person holding it by hand (heldBy) and why, and the Runs waiting for it."
  },
  {
    name: 'releaseClaim',
    parameters: ['workspaceId', 'resource', 'input'],
    namespacePath: ['claims', 'release'],
    tags: ['claims'],
    summary:
      "Lets a held resource go with input.reason, which is audited: a person's hold first, else the Run's claim. The oldest Run waiting for it gets it. Any Workspace member may."
  },
  {
    name: 'holdClaim',
    parameters: ['workspaceId', 'resource', 'input'],
    namespacePath: ['claims', 'hold'],
    tags: ['claims'],
    summary:
      'Holds a resource by hand with input.reason, which is audited: no Run gets it until claims.release lets it go. Holding `merge:<RepoBinding id>:<branch>` stops Conductor merging into that branch; changeRequests.mergeThrough lets one ChangeRequest through.'
  },
  {
    name: 'uploadKitBundle',
    parameters: ['workspaceId', 'digest', 'input'],
    namespacePath: ['kits', 'uploadBundle'],
    tags: ['kits'],
    summary:
      "Uploads a built Kit's bundle (input.bundle, base64) under its SHA-256 hex digest, before planning or deploying it. Idempotent."
  },
  {
    name: 'planKit',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['kits', 'plan'],
    tags: ['kits'],
    summary:
      'Plans deploying a Kit already built and uploaded (input: name, digest, declarations, protocolVersion, provenance, teamId for a Team): Loops and Agents created, changed and removed, and conflicts.'
  },
  {
    name: 'deployKit',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['kits', 'deploy'],
    tags: ['kits'],
    summary:
      "Deploys a Kit already built and uploaded, against input.expectedVersion (the plan's currentVersion). Any member deploys to a Team; the Workspace takes an owner or admin."
  },
  {
    name: 'createDevKit',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['kits', 'dev'],
    tags: ['kits'],
    summary:
      "Stores an uploaded build of the author's working tree (input: digest, declarations, protocolVersion, provenance) as a dev version that resolves for no one; start a Run of it with devVersionId. Needs the author's personal Runner."
  },
  {
    name: 'listKits',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['kits', 'list'],
    tags: ['kits'],
    summary: "The Workspace's Kits, and one Team's with options.teamId, with their current versions."
  },
  {
    name: 'getKit',
    parameters: ['workspaceId', 'name', ['options', false]],
    namespacePath: ['kits', 'get'],
    tags: ['kits'],
    summary: 'A Kit with every version: digest, provenance, who deployed it and when.'
  },
  {
    name: 'removeKit',
    parameters: ['workspaceId', 'name', ['options', false]],
    namespacePath: ['kits', 'remove'],
    tags: ['kits'],
    summary: "Removes a Kit (options.teamId for a Team's) and the Loops and Agents it declares. Audited."
  },
  {
    name: 'listKitInstalls',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['kits', 'installs', 'list'],
    tags: ['kits'],
    summary:
      "Kits installed from npm on the Workspace, a Team (options.teamId), or the caller's own (options.me), with version, pin, last check and problem."
  },
  {
    name: 'previewKitInstall',
    parameters: ['workspaceId', 'query'],
    namespacePath: ['kits', 'installs', 'preview'],
    tags: ['kits'],
    summary:
      'What an npm Kit (query.name; its latest, or query.version) brings before it is added: Loops with When Clauses, Agents, skills, plugins with hooks, MCP servers with hosts, and the Secrets its MCP config names.'
  },
  {
    name: 'addKitInstall',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['kits', 'installs', 'add'],
    tags: ['kits'],
    summary:
      "Adds an npm Kit (input.name) to the Workspace, a Team (input.teamId) or the caller (input.me), following npm's latest; its Loops act for the caller."
  },
  {
    name: 'pinKitInstall',
    parameters: ['workspaceId', 'name', 'input', ['options', false]],
    namespacePath: ['kits', 'installs', 'pin'],
    tags: ['kits'],
    summary: 'Installs npm version input.version of an installed Kit and keeps it there.'
  },
  {
    name: 'unpinKitInstall',
    parameters: ['workspaceId', 'name', ['options', false]],
    namespacePath: ['kits', 'installs', 'unpin'],
    tags: ['kits'],
    summary: "Lets an installed Kit follow npm's latest again, checking now."
  },
  {
    name: 'removeKitInstall',
    parameters: ['workspaceId', 'name', ['options', false]],
    namespacePath: ['kits', 'installs', 'remove'],
    tags: ['kits'],
    summary: 'Removes an installed Kit: its Loops stop starting and its setup stops reaching agents.'
  },
  {
    name: 'listOwnerKits',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['kits', 'owner', 'list'],
    tags: ['kits'],
    summary:
      "The Kits a Team's (options.teamId) or the Workspace's Tasks get, nearest first, each with its version and whether deployed or installed."
  },
  {
    name: 'getKitChain',
    parameters: ['workspaceId'],
    namespacePath: ['kits', 'chain', 'get'],
    tags: ['kits'],
    summary:
      "The Kits the caller's machines get, nearest first, with versions and setup digests; installs with no version are skipped with their problem."
  },
  {
    name: 'getKitSetup',
    parameters: ['workspaceId', 'digest'],
    namespacePath: ['kits', 'chain', 'setup'],
    tags: ['kits'],
    summary: "A setup archive of a Kit in the caller's chain, by digest."
  },
  {
    name: 'listDeployBindings',
    parameters: ['workspaceId'],
    namespacePath: ['kits', 'bindings', 'list'],
    tags: ['kits'],
    summary: "The Workspace's Deploy Bindings: which repository branch deploys which Kit from CI, and who made each."
  },
  {
    name: 'createDeployBinding',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['kits', 'bindings', 'create'],
    tags: ['kits'],
    summary:
      "Binds a branch of a RepoBinding (input.repoBindingId, input.branch) to deploy a Kit (input.kitName, input.teamId for a Team's) from CI with the job's OIDC token, acting for the owner or admin who binds it."
  },
  {
    name: 'deleteDeployBinding',
    parameters: ['workspaceId', 'bindingId'],
    namespacePath: ['kits', 'bindings', 'delete'],
    tags: ['kits'],
    summary: 'Removes a Deploy Binding; its pipeline can no longer deploy. Workspace owners and admins only.'
  },
  {
    name: 'listRepoBindings',
    parameters: ['workspaceId'],
    namespacePath: ['repoBindings', 'list'],
    tags: ['repo-bindings']
  },
  {
    name: 'createRepoBinding',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['repoBindings', 'create'],
    tags: ['repo-bindings']
  },
  {
    name: 'getRepositoryReadiness',
    parameters: ['workspaceId', 'repoBindingId'],
    namespacePath: ['repoBindings', 'readiness'],
    tags: ['repo-bindings'],
    summary:
      'Whether a repository resolves checks at its default target branch: none when it has neither a kitman.config.ts nor a conventional task, so Kitman offers to file a Task that makes it ready for agents.'
  },
  {
    name: 'removeRepoBinding',
    parameters: ['workspaceId', 'repoBindingId'],
    namespacePath: ['repoBindings', 'remove'],
    tags: ['repo-bindings'],
    summary: 'Unbind a repository from the Workspace, deleting the webhook Kitman made for it.'
  },
  {
    name: 'listRepoTokens',
    parameters: ['workspaceId', 'repoBindingId'],
    namespacePath: ['repoBindings', 'tokens', 'list'],
    tags: ['repo-bindings'],
    summary:
      "The tokens entered for a GitLab repository's Runners where Kitman cannot make them: each one's purpose, who entered it, when, and when it ends. Tokens are never returned. Only a person may, never an agent."
  },
  {
    name: 'setRepoToken',
    parameters: ['workspaceId', 'repoBindingId', 'purpose', 'input'],
    namespacePath: ['repoBindings', 'tokens', 'set'],
    tags: ['repo-bindings'],
    summary:
      "Enters a GitLab repository's token (input.token) for one purpose, fetch, push or agent, or replaces it, once GitLab says that it has not ended, reaches that project only and holds what the purpose needs. Only a person may, never an agent. Audited without the token."
  },
  {
    name: 'removeRepoToken',
    parameters: ['workspaceId', 'repoBindingId', 'purpose'],
    namespacePath: ['repoBindings', 'tokens', 'remove'],
    tags: ['repo-bindings'],
    summary: "Forgets a GitLab repository's token for one purpose. Only a person may, never an agent. Audited."
  },
  {
    name: 'moveRepoBinding',
    parameters: ['workspaceId', 'repoBindingId', 'input'],
    namespacePath: ['repoBindings', 'move'],
    tags: ['repo-bindings'],
    summary:
      'Gives a repository to a Team (input.team), or to the Workspace when input.team is null. Moving to a Team takes its membership. Audited.'
  },
  {
    name: 'moveMemory',
    parameters: ['workspaceId', 'memoryId', 'input'],
    namespacePath: ['memories', 'move'],
    tags: ['memories'],
    summary:
      'Gives a Memory of the Workspace or a Team to a Team (input.team), or to the Workspace when input.team is null. Audited.'
  },
  {
    name: 'moveDecision',
    parameters: ['workspaceId', 'decisionId', 'input'],
    namespacePath: ['decisions', 'move'],
    tags: ['decisions'],
    summary:
      'Gives a Decision of the Workspace or a Team to a Team (input.team), or to the Workspace when input.team is null. Audited.'
  },
  {
    name: 'moveSecret',
    parameters: ['workspaceId', 'name', 'input', ['options', false]],
    namespacePath: ['secrets', 'move'],
    tags: ['secrets'],
    summary:
      "Moves a Team's Secret (options.teamId) or the Workspace's to a Team (input.team) or the Workspace (null), resealed; the one set for a Deploy Target with options.deployTarget. Into or out of the Workspace, or a Deploy Target's, takes an owner or admin. Audited."
  },
  {
    name: 'getTeamDeliverySettings',
    parameters: ['teamId'],
    namespacePath: ['repoBindings', 'getTeamSettings'],
    tags: ['repo-bindings']
  },
  {
    name: 'updateTeamDeliverySettings',
    parameters: ['teamId', 'input'],
    namespacePath: ['repoBindings', 'updateTeamSettings'],
    tags: ['repo-bindings']
  },
  {
    name: 'listChangeRequests',
    parameters: ['teamId', ['options', false]],
    namespacePath: ['changeRequests', 'list'],
    tags: ['change-requests']
  },
  {
    name: 'listFindings',
    parameters: ['options'],
    namespacePath: ['findings', 'list'],
    tags: ['findings'],
    readOnly: true,
    idempotent: true,
    summary:
      'List Review findings with their raising StepAttempts and fate history, filtered by `runId` or `changeRequestId`. ChangeRequest reads include only findings whose originating Review Run the caller may read.'
  },
  {
    name: 'createChangeRequest',
    parameters: ['teamId', 'input'],
    namespacePath: ['changeRequests', 'create'],
    tags: ['change-requests']
  },
  {
    name: 'listReleases',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['releases', 'list'],
    tags: ['releases'],
    summary:
      "The Workspace's Releases newest first, or with `repoBindingId` one repository's, with `tag` only those of that tag, with `prereleases: false` full versions only, and with `cursor`, a page's `nextCursor`, the older ones after it: each tag a Run's `release` Step cut or a person or tool published on the forge, with its version, `prerelease`, revision, branch, `previousTag` (the previous full version), notes, the Run that cut it, `state`, `pending` until Kitman has read its contents from the forge, `changeRequests`, those it contains with their Tasks, `deployTargets`, where it was deployed: each `target` with `since` when it runs the Release and its `latest` Deploy of it, and `projectedStatus`: `deploy-failed` while its latest Deploy to a target failed, else `latest` or `superseded`, the same in every read of the Release. A Release in a Team, or of a repository, you may not see is left out."
  },
  {
    name: 'listReleaseStatuses',
    parameters: ['workspaceId'],
    namespacePath: ['releases', 'statuses'],
    tags: ['releases'],
    summary:
      "Each repository's release standing, by name: its `latestRelease`, `changeRequests`, those merged since it, or ever, that no Release contains (at most 20, `truncated` when more wait), the `missions` whose Tasks they deliver, and `projectedStatus`: `never-released`, `up-to-date` or `changes-waiting`, with the count in `facts.changesWaiting` and, where Missions can be released, a first Release included, the `release-now` action with those Missions. Release one with `missions.release` and its `repoBindingId`. A repository, ChangeRequest or Mission you may not see is left out."
  },
  {
    name: 'getRelease',
    parameters: ['workspaceId', 'releaseId'],
    namespacePath: ['releases', 'get'],
    tags: ['releases'],
    summary:
      'One Release with `deployTargets`, where it was deployed as `releases.list` gives it, and what it contains: `changeRequests`, those that merged as commits between its previous full version and its revision, by a merge commit, a squash or a rebase, each with the Tasks linked to it; a ChangeRequest or Task you may not see is left out. A prerelease names `previousPrerelease`, the previous prerelease of its version, and `sincePrerelease`, the ids of the ChangeRequests it adds to it.'
  },
  {
    name: 'compareReleases',
    parameters: ['workspaceId', 'releaseId', 'sinceId'],
    namespacePath: ['releases', 'compare'],
    tags: ['releases'],
    summary:
      'Two Releases of one repository compared, older to newer whichever order they are given: `changeRequests` the newer contains, with the Releases it follows by previous full version, that the older and the Releases it follows lack, each with its Tasks. `incomplete` is true while one of those Releases is not read yet, or when the records Kitman keeps do not link the newer back to the older by previous full versions.'
  },
  {
    name: 'listUnreleased',
    parameters: ['workspaceId', 'repoBindingId'],
    namespacePath: ['releases', 'unreleased'],
    tags: ['releases'],
    summary:
      "What a repository's next Release ships, per branch: its default branch and each branch it has a Release from or merged ChangeRequests into, with `since`, the newest Release cut from it (`sinceHidden` when that is one you may not see), and `changeRequests`, those merged into it that no Release contains, with their Tasks. `mayBeReleased` is true when some of them, listed or not, may already be released: they merged before a Release whose contents Kitman lacks was published, or before the repository's newest Release was published, while the forge has not said which commit they merged as. Read from Kitman's records of merges and Releases, not the forge."
  },
  {
    name: 'listDeploys',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['deploys', 'list'],
    tags: ['deploys'],
    summary:
      "The Workspace's Deploys newest first, or with `repoBindingId` one repository's, and with `target` or `tag` only those: each deploy of a tag to a Deploy Target, such as `production`, that a Loop's `recordDeploy` Step or a `deploy` Event recorded, with its `revision`, `status` (`deployed`, `failed`, `rolled_back` or `rollback_failed`), `detail`, and the `runId` or `eventId` it came from. A repository you may not see is left out."
  },
  {
    name: 'getDeployTargets',
    parameters: ['workspaceId', 'repoBindingId'],
    namespacePath: ['deployTargets', 'get'],
    tags: ['deploys'],
    summary:
      "A repository's Deploy Targets: `order`, its ordered list as set, and `targets`, those it lists in that order and then any other with a Deploy or Runners, each with `listed`, `runners` (the only Runners that deploy to it, each with its `id`, `name` and `role`, `accepts`, the variables its machine accepts the target's deploys with, absent until it accepts them, and `outOfReach` when it gets none; absent when it names none), `consent` (the `repository` and `variables` each machine must accept with `kitman runner deploys accept <repository> <target> --allow <variables>`), `approval` (the deploy files last approved for it, at which `tag`, by whom and when), `running` (the `tag`, `revision` and `since` of its latest `deployed` or `rolled_back` Deploy; absent until one) and its `latest` Deploy. Not found for a repository you may not see."
  },
  {
    name: 'getDeployTargetsView',
    parameters: ['workspaceId', 'repoBindingId'],
    namespacePath: ['deployTargets', 'view'],
    tags: ['deploys'],
    summary:
      "A repository's Deploy Targets in its order, then any other a Deploy named, each with `running` and `runningRelease`, the Release it runs and since when; `waiting`, the Releases published after that one, or all while it runs none, newest first and at most 20 (`waitingTruncated` when more wait), each with its `changeRequests` and their Tasks and its `latestDeploy` to the target; and `history`, its Deploys newest first, at most 20 (`historyTruncated`), each with its `status` and `runId`. `runners`, `consent` and `approval` are as `deployTargets.get` gives them. Start the `deploy` Loop with `{ tag, target, repoBindingId }` to deploy a waiting Release. Not found for a repository you may not see."
  },
  {
    name: 'getRepoReleaseCommand',
    parameters: ['workspaceId', 'repoBindingId'],
    namespacePath: ['releases', 'command'],
    tags: ['releases'],
    summary:
      "Reads a repository's configured `commands.release` from `kitman.config.ts` (including relative `extends`) on its default branch via the forge, returning `status: 'none'`, `'configured'` (with `command`, optional `directory`, and `configFile`), or `'unread'` (with `reason`). Not found for a repository you may not see."
  },
  {
    name: 'setDeployTargets',
    parameters: ['workspaceId', 'repoBindingId', 'targets'],
    namespacePath: ['deployTargets', 'set'],
    tags: ['deploys'],
    summary:
      "Sets a repository's ordered list of Deploy Targets, such as `['staging', 'production']`, which views and promotion read; it gives back what `deployTargets.get` does. A Deploy may still name a target the list leaves out."
  },
  {
    name: 'setDeployTargetRunners',
    parameters: ['workspaceId', 'repoBindingId', 'target', 'runners'],
    namespacePath: ['deployTargets', 'setRunners'],
    tags: ['deploys'],
    summary:
      "Names, as a Workspace owner or admin, the only Runners that deploy to a Deploy Target, by id, whoever starts the Run; it gives back what `deployTargets.get` does. Each runs one such deploy at a time beside its other work, and a target one at a time; while none is online the deploy waits and the Workspace's owners and admins are told. With `[]`, the personal Runner of whoever started the Run deploys to it, as before. A Runner must be of the Workspace and serve the repository; a personal one is named only by its owner, unless its role is `deploy`."
  },
  {
    name: 'getChangeRequest',
    parameters: ['changeRequestId'],
    namespacePath: ['changeRequests', 'get'],
    tags: ['change-requests']
  },
  {
    name: 'updateChangeRequest',
    parameters: ['changeRequestId', 'input'],
    namespacePath: ['changeRequests', 'update'],
    tags: ['change-requests']
  },
  {
    name: 'getChangeRequestReadiness',
    parameters: ['changeRequestId'],
    namespacePath: ['changeRequests', 'getReadiness'],
    tags: ['change-requests']
  },
  {
    name: 'refreshChangeRequest',
    parameters: ['changeRequestId'],
    namespacePath: ['changeRequests', 'refresh'],
    tags: ['change-requests']
  },
  {
    name: 'mergeThroughChangeRequest',
    parameters: ['changeRequestId'],
    namespacePath: ['changeRequests', 'mergeThrough'],
    tags: ['change-requests'],
    summary:
      "Lets one ChangeRequest merge while a person holds its target branch's merge turn: its Conductor gets the turn, which stays held for every other Run. Audited. Not found when nobody holds the turn."
  },
  {
    name: 'recordChangeRequestReview',
    parameters: ['changeRequestId', 'input'],
    namespacePath: ['changeRequests', 'recordReview'],
    tags: ['change-requests'],
    summary:
      'Review or approve a ChangeRequest. Only a person signed in as themselves can approve, naming the head they read in `headCommitSha`, and not a ChangeRequest they opened; that approval is the independent Kitman approval readiness needs, and Loops waiting on `change_request.approval`, such as Conductor, resume on it. An agent, or a tool acting for a person such as Code Mode, is refused an approval because it may be working in the Run that wrote the change; it can still comment or request changes.'
  },
  {
    name: 'submitChangeRequestReview',
    parameters: ['changeRequestId', 'input'],
    namespacePath: ['changeRequests', 'submitReview'],
    tags: ['change-requests'],
    summary:
      'Submit a review with comments anchored to diff lines (file, side, lines, head commit): Comment, Request changes or Approve. Request changes sends every comment as one note to the Run working on the ChangeRequest, or starts the next Run of the Loop that wrote it on its branch, and says where the note went.'
  },
  {
    name: 'listChangeRequestReviewComments',
    parameters: ['changeRequestId'],
    namespacePath: ['changeRequests', 'reviewComments'],
    tags: ['change-requests'],
    summary:
      "The ChangeRequest's review comments, oldest first, each with where it stands: queued, sent or not delivered to a Run, resolved, and the commit that Run pushed after reading it."
  },
  {
    name: 'resolveChangeRequestReviewComment',
    parameters: ['changeRequestId', 'commentId', 'input'],
    namespacePath: ['changeRequests', 'resolveReviewComment'],
    tags: ['change-requests']
  },
  {
    name: 'redeliverChangeRequestReview',
    parameters: ['changeRequestId', 'reviewId', ['input', false]],
    namespacePath: ['changeRequests', 'redeliverReview'],
    tags: ['change-requests'],
    summary:
      'Send a request for changes whose note reached no agent again, to the Run working on the ChangeRequest now, or to the next Run it starts.'
  },
  {
    name: 'reportPipelineResult',
    parameters: ['changeRequestId', 'input'],
    namespacePath: ['changeRequests', 'reportPipeline'],
    tags: ['change-requests'],
    summary:
      'Report the result of a pipeline run outside the forge (such as with gitlab-ci-local) for the ChangeRequest at `head`; Loops waiting on `change_request.pipeline` resume as for a forge pipeline.'
  },
  {
    name: 'listProposals',
    parameters: ['teamId', ['options', false]],
    namespacePath: ['proposals', 'list'],
    tags: ['proposals']
  },
  {
    name: 'listWorkspaceProposals',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['proposals', 'listWorkspace'],
    tags: ['proposals']
  },
  {
    name: 'getProposal',
    parameters: ['proposalId', ['options', false]],
    namespacePath: ['proposals', 'get'],
    tags: ['proposals'],
    summary:
      'A Proposal with its revisions, comments and checks; with `revision`, only that revision, such as the accepted revision a Mission records as the source of its scope, rationale and Team.'
  },
  {
    name: 'applyProposal',
    parameters: ['proposalId', 'input'],
    namespacePath: ['proposals', 'apply'],
    tags: ['proposals'],
    summary:
      "Apply an approved Proposal's latest revision; a mission Proposal creates its planned Mission once, and applying it again returns that Mission; a model_profile, agent_rule, or classifier Proposal writes a new revision when its base revision still matches. A mission Proposal is decided by its Vision's owner or a Workspace admin, in person or through their own agent, which sends personsWords."
  },
  {
    name: 'revertProposal',
    parameters: ['proposalId', 'input'],
    namespacePath: ['proposals', 'revert'],
    tags: ['proposals'],
    summary:
      'Revert an applied model_profile, agent_rule, or classifier Proposal by restoring its base revision (or deleting the rule it created).'
  },
  {
    name: 'listMissionProposals',
    parameters: ['visionId'],
    namespacePath: ['proposals', 'listMission'],
    tags: ['proposals'],
    summary: "A Vision's open mission Proposals, by rank, each with its latest revision."
  },
  {
    name: 'proposeMission',
    parameters: ['visionId', 'input'],
    namespacePath: ['proposals', 'proposeMission'],
    tags: ['proposals'],
    summary:
      "Propose a Mission for a Vision: its name, Promise, scope in and out, rationale naming the Vision's measures it serves, rank, Team and optional target date. Only the Vision's owner or a Workspace admin accepts it."
  },
  {
    name: 'reviseMissionProposal',
    parameters: ['visionId', 'proposalId', 'input'],
    namespacePath: ['proposals', 'reviseMission'],
    tags: ['proposals'],
    summary:
      "Revise an open mission Proposal for a Vision: the whole Mission as it should now read, in proposeMission's shape, recorded as its next revision for review."
  },
  {
    name: 'approveProposal',
    parameters: ['proposalId', ['input', false]],
    namespacePath: ['proposals', 'approve'],
    tags: ['proposals'],
    summary:
      "Approve an open Proposal. A Task Proposal names the Team its Task goes to. A mission Proposal names the revision reviewed and is decided by its Vision's owner or a Workspace admin, in person or through their own agent, which sends personsWords; apply it next to create its Mission."
  },
  {
    name: 'rejectProposal',
    parameters: ['proposalId', 'input'],
    namespacePath: ['proposals', 'reject'],
    tags: ['proposals'],
    summary:
      "Reject an open Proposal, naming the revision reviewed. A mission Proposal is decided by its Vision's owner or a Workspace admin, in person or through their own agent, which sends personsWords."
  },
  {
    name: 'getProposalDecision',
    parameters: ['proposalId'],
    namespacePath: ['proposals', 'decision'],
    tags: ['proposals'],
    readOnly: true,
    summary:
      'Read a Proposal waiting on a person in the decision schema, with its options, typed diff table, acceptsDrafts: false, and askerWriting.'
  },
  {
    name: 'decideProposal',
    parameters: ['proposalId', 'input'],
    namespacePath: ['proposals', 'decide'],
    tags: ['proposals'],
    summary:
      'Accept (approve and apply) or reject a Proposal through the existing Proposal operations and authority rules; reject records the optional reason.'
  },
  {
    name: 'listProposalMessages',
    parameters: ['proposalId', ['options', false]],
    namespacePath: ['proposals', 'messages'],
    tags: ['proposals'],
    readOnly: true,
    summary: "A Proposal's comments as conversation messages, oldest first, paged by cursor."
  },
  {
    name: 'replyOnProposal',
    parameters: ['proposalId', 'input'],
    namespacePath: ['proposals', 'reply'],
    tags: ['proposals'],
    summary:
      "Reply in an open Proposal's conversation as a person who may decide it; streams on the Proposal's decision live scope and records proposal.replied when authored by a PM Run."
  },
  {
    name: 'listDecisions',
    parameters: ['scopeType', 'scopeId', ['options', false]],
    namespacePath: ['decisions', 'list'],
    tags: ['decisions']
  },
  { name: 'getDecision', parameters: ['decisionId'], namespacePath: ['decisions', 'get'], tags: ['decisions'] },
  {
    name: 'overturnDecision',
    parameters: ['decisionId'],
    namespacePath: ['decisions', 'overturn'],
    tags: ['decisions'],
    summary:
      'Reopen an active PM-chosen Decision in the owning PM Run as a human-only overturn Question addressed to you, with the PM choice marked by `overturns`. Choosing another option supersedes the old Decision, records a replacing person Decision, triggers write-back, and for taste decisions proposes a Taste Memory.'
  },
  {
    name: 'getRun',
    parameters: ['runId'],
    namespacePath: ['runs', 'get'],
    tags: ['runs']
  },
  {
    name: 'listStepAttempts',
    parameters: ['runId'],
    namespacePath: ['runs', 'listStepAttempts'],
    tags: ['runs']
  },
  {
    name: 'explainChoice',
    parameters: ['attemptId'],
    namespacePath: ['choices', 'explain'],
    tags: ['choices', 'runs'],
    summary: 'Explain why a StepAttempt ran on its Harness, model and effort.',
    examples: ["await kitman.choices.explain('attempt-123')"],
    readOnly: true,
    idempotent: true,
    destructive: false
  },
  {
    name: 'startRun',
    parameters: ['input'],
    namespacePath: ['runs', 'start'],
    tags: ['runs'],
    summary:
      'Start a Run of a Loop from words and the caller’s checkout (remote, branch, Team), or for the Task `task` names by id or key; Kitman infers the Loop Input, Task and Outcome and names any required input it could not fill. A Build on a Task with an unsettled Build returns that Build with `reused`. With `fresh`, a Build that writes the Task’s branch is refused with `task_run_unsettled` while another Build on that Task has not settled; the error names that Run when you can read it. A person may give `sandbox`: the Run’s agents and checks, and those of its Child Runs, then run in `vm`, or in `current`, a Runner’s backend other than `vm`, whatever the Runner is set to; an agent, a Schedule or an Event is refused.',
    examples: [
      "await kitman.runs.start({ workspaceId: 'ws-1', loop: 'plan', words: 'add SSO to admin', context: { teamId: 'team-1' } })",
      "await kitman.runs.start({ workspaceId: 'ws-1', loop: 'research', task: 'KIT-42' })"
    ]
  },
  {
    name: 'previewRunStart',
    parameters: ['input'],
    namespacePath: ['runs', 'preview'],
    tags: ['runs'],
    summary:
      "What `runs.start` would infer for a launch (Team, repository, branch, ChangeRequest, Outcome and Loop Input) and which required inputs it would still miss, without starting a Run. A Loop that requires a ChangeRequest gets the Task's only open one; with several, `message` names them."
  },
  {
    name: 'listProgramLoops',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['loops', 'listPrograms'],
    tags: ['loops'],
    summary:
      'Each Loop a Run can start in the Workspace, or in `teamId`: the Kit that declares it, the layer it resolves from (team or workspace), the bundle digest a new Run pins, and `schedules`, every Schedule of it you may see.'
  },
  {
    name: 'showProgramLoop',
    parameters: ['workspaceId', 'loop', ['options', false]],
    namespacePath: ['loops', 'show'],
    tags: ['loops'],
    summary:
      "A Loop as it resolves: the Kit that declares it, its layer, the bundle digest a new Run pins, each Input field with its description, type, whether it is required and its default, its Input and Output JSON Schemas, the ends its outline reads, the capabilities its Run needs, each When Clause with its name, Event and filter, and `schedules`: every Schedule of it you may see, its offered one (`offered` until someone turns it on, then `on` or `off` in each place) and each Team's own, with its rule in words. The Input, Output, ends and capabilities are what a Run's `callableLoops` Step lists for it."
  },
  {
    name: 'setLoopSchedule',
    parameters: ['workspaceId', 'loop', 'input'],
    namespacePath: ['loops', 'setSchedule'],
    tags: ['loops'],
    summary:
      "Turns the Loop's offered Schedule on or off. A Loop whose Schedule's scope is `team-repository` turns on for one Team (`teamId`) and one of its RepoBindings (`repoBindingId`) at a time, and each scheduled Run starts in that Team on that repository; turning off stops that opt-in alone, also where the Loop no longer offers its Schedule. Installing or deploying a Kit turns no Schedule on. Its scheduled Runs act for the person who turned it on."
  },
  {
    name: 'setScheduleVersionEnabled',
    parameters: ['input'],
    namespacePath: ['schedules', 'setEnabled'],
    tags: ['schedules'],
    idempotent: true,
    summary:
      "Turns a Team's Schedule on or off, by the `scheduleId` a `team` entry of a Loop's `schedules` or `schedules.listUnbound` gives. It publishes a new current version with the other status and nothing else changed, for a person, or their agent, who may publish a version for that Team; the scheduled Runs then act for the person who turned it on. A Loop's offered Schedule turns on and off with `loops.setSchedule` instead, and a measure's in its Vision's settings.",
    examples: ["await kitman.schedules.setEnabled({ scheduleId: 'schedule-1', enabled: false })"]
  },
  {
    name: 'listUnboundSchedules',
    parameters: ['workspaceId'],
    namespacePath: ['schedules', 'listUnbound'],
    tags: ['schedules'],
    summary:
      "The Schedules with no Loop to start: a Team's from before Schedules named one, one whose Loop (`loopId`) its Team or the Workspace no longer has, and those catalog measures record on, each with its Team or measure, name, rule, the rule in words and whether it is on. The first two start nothing until published with a Loop the Team has. `schedules.setEnabled` switches a Team's; one that is `offered` turns off with `loops.setSchedule` and its Team and repository."
  },
  {
    name: 'setLoopWhenClause',
    parameters: ['teamId', 'loop', 'input'],
    namespacePath: ['loops', 'setWhen'],
    tags: ['loops'],
    summary:
      "Turns the Loop's When Clause on an Event type on or off for the Team. An opt-in clause, such as Conductor on a linked ChangeRequest's failed pipeline, starts no Run until a Team turns it on."
  },
  {
    name: 'getLoopInputDefaults',
    parameters: ['workspaceId', 'loop', ['options', false]],
    namespacePath: ['loops', 'inputDefaults', 'get'],
    tags: ['loops'],
    summary:
      "A layer's Input Defaults for the Loop: the Workspace's, or with `teamId` a Team's, or with `missionId` a Mission's (read in `teamId`'s Team when both are given). Lists each Input field with its description, then an entry for the Loop and one for each When Clause: the layer's own values, whether it turned that clause off, why the Loop's Input schema refuses a value, and what it inherits for each field with the layer it comes from."
  },
  {
    name: 'setLoopInputDefaults',
    parameters: ['workspaceId', 'loop', 'input'],
    namespacePath: ['loops', 'inputDefaults', 'set'],
    tags: ['loops'],
    summary:
      "Changes a layer's Input Default for the Loop, or with `when` for one of its When Clauses by name: the Workspace's, or with `teamId` a Team's, or with `missionId` a Mission's. `values` sets those fields, `unset` removes these and keeps the rest; `off: true` turns that When Clause off for the layer, `off: false` back on. Refuses a field the Loop's Input does not declare and a value its schema refuses. A Run's own Input wins over every default."
  },
  {
    name: 'clearLoopInputDefaults',
    parameters: ['workspaceId', 'loop', ['options', false]],
    namespacePath: ['loops', 'inputDefaults', 'clear'],
    tags: ['loops'],
    summary:
      "Clears a layer's Input Default for the Loop, or with `when` for one of its When Clauses, turning that clause back on for the layer."
  },
  {
    name: 'listAutomaticStarts',
    parameters: ['teamId', ['options', false]],
    namespacePath: ['loops', 'automaticStarts'],
    tags: ['loops'],
    summary:
      'What recent Events did to program Loops in a Team: the Run each started, or the reason it started none, such as an Input that fails the Loop Input schema or a Loop no one deployed.'
  },
  {
    name: 'listProgramAgents',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['agents', 'listPrograms'],
    tags: ['agents'],
    readOnly: true,
    idempotent: true,
    summary:
      'Each Agent as it resolves in the Workspace or `teamId` (or each role of `loop`), merged with the Agent it extends and patched by matching Agent Rules.'
  },
  {
    name: 'resolvedAgent',
    parameters: ['workspaceId', 'options'],
    namespacePath: ['agents', 'resolved'],
    tags: ['agents'],
    readOnly: true,
    idempotent: true,
    summary:
      'One Agent as it resolves in the Workspace or `options.teamId` (optionally within `options.loop`), with explicit sources naming the layer, Agent Rule, or Model Profile that set each field.'
  },
  {
    name: 'resolveAgent',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['agents', 'resolve'],
    tags: ['agents'],
    readOnly: true,
    idempotent: true,
    summary:
      'Dry-run resolve an Agent for the Workspace or `input.teamId`, optional `input.loop`/`input.role`, optional `input.taskId`, and optional `input.facts` without writing anything. Returns resolved Agent fields, ordered candidates with sources, rules considered and matched, Classifier results and stages, and every Fact read with its value and origin (`given`, `task`, or `unknown`).'
  },
  {
    name: 'reportAgents',
    parameters: ['workspaceId', 'options'],
    namespacePath: ['agents', 'report'],
    tags: ['agents'],
    readOnly: true,
    summary:
      'Per-Agent report of how each Harness, model, and effort performed in `[since, until]`, with Step fallback measures and Review finding fates.'
  },
  {
    name: 'signalsQuery',
    parameters: ['workspaceId', 'options'],
    namespacePath: ['signals', 'query'],
    tags: ['signals'],
    readOnly: true,
    summary:
      'Queries active (unsuperseded) platform Signals grouped by attribution dimensions with count, sum, mean, median, p90, and unknown counts.'
  },
  {
    name: 'showRun',
    parameters: ['runId'],
    namespacePath: ['runs', 'show'],
    tags: ['runs'],
    summary: 'A Run with its agent Steps, Questions, Child Runs and what it is waiting on.'
  },
  {
    name: 'listInbox',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['inbox', 'list'],
    tags: ['inbox'],
    summary:
      'Your Inbox in the Workspace: one item per Task, Run or Proposal, newest first, with its Notifications and the action it asks of you (answer, review, decide, retry, runner_offline). `filter` is inbox (default), unread, snoozed or done.'
  },
  {
    name: 'inboxCounts',
    parameters: ['workspaceId'],
    namespacePath: ['inbox', 'counts'],
    tags: ['inbox'],
    summary: 'How many items your Inbox shows, and how many have something unread.'
  },
  {
    name: 'showMyTeams',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['inbox', 'myTeams'],
    tags: ['inbox'],
    summary:
      'Runs on Tasks of your Teams, and Runs with no Task, one card per Task, in needsYou (open Questions, failed or stopped Runs), waitingOnYou (a ChangeRequest to review or a Proposal to decide), working and finished. Filter with `teamId`.'
  },
  {
    name: 'showReviewQueue',
    parameters: ['workspaceId'],
    namespacePath: ['inbox', 'reviewQueue'],
    tags: ['inbox'],
    summary:
      'Everything waiting on you across your Teams, oldest first: ChangeRequests a Run waits on a person to approve, plans to review, open Run Questions and, for owners and admins, proposed Memory. Each item names its Task, Run, when it was asked and who asked.'
  },
  {
    name: 'getDecisionInboxNeedsYou',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['decisionInbox', 'needsYou'],
    tags: ['decisionInbox'],
    readOnly: true,
    idempotent: true,
    summary:
      'Open Questions whose PM turn ended (or that had no PM), Proposals and Mission drafts waiting on you, ranked by held Tasks descending then askedAt ascending, with header metrics.'
  },
  {
    name: 'getDecisionInboxDecision',
    parameters: ['workspaceId', 'ref', 'id', ['options', false]],
    namespacePath: ['decisionInbox', 'decision'],
    tags: ['decisionInbox'],
    readOnly: true,
    idempotent: true,
    summary:
      'One decision in full by DecisionRef (question or proposal): its schema, acceptsDrafts, askerWriting, first page of conversation, hand-on reasons, viewer-only pending answer, and held Tasks with projected status.'
  },
  {
    name: 'getDecisionInboxCount',
    parameters: ['workspaceId'],
    namespacePath: ['decisionInbox', 'count'],
    tags: ['decisionInbox'],
    readOnly: true,
    idempotent: true,
    summary: 'Exact Needs you count for the viewer (for rail badge and desktop app).'
  },
  {
    name: 'getDecisionInboxInProgress',
    parameters: ['workspaceId'],
    namespacePath: ['decisionInbox', 'inProgress'],
    tags: ['decisionInbox'],
    readOnly: true,
    idempotent: true,
    summary:
      'Top-level Runs whose Delivery Owner is you that have not settled (plus unretried failed, canceled, or expired Runs on open Tasks), with projected status, actions, Task, and current Step by display name, ordered by projected since.'
  },
  {
    name: 'getDecisionInboxClosed',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['decisionInbox', 'closed'],
    tags: ['decisionInbox'],
    readOnly: true,
    idempotent: true,
    summary:
      'Settled Questions and Proposals you could have decided, newest first, with cursor pagination, optional filter (pm | mine | no_longer_needed), precedent names, write-backs, closedBecause, and overturnable flag.'
  },
  {
    name: 'getDecisionInboxShipped',
    parameters: ['workspaceId'],
    namespacePath: ['decisionInbox', 'shipped'],
    tags: ['decisionInbox'],
    readOnly: true,
    idempotent: true,
    summary:
      'Merged Tasks per day by visible Mission across the Workspace caughtUpDays window in the viewer time zone, with decided set on days the viewer settled a decision.'
  },
  {
    name: 'markInboxRead',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['inbox', 'read'],
    tags: ['inbox'],
    summary: 'Mark Inbox items read, by `subjects` ({ kind: task|run|proposal, id }).'
  },
  {
    name: 'markInboxUnread',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['inbox', 'unread'],
    tags: ['inbox'],
    summary: 'Mark Inbox items unread.'
  },
  {
    name: 'markInboxDone',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['inbox', 'done'],
    tags: ['inbox'],
    summary: 'Mark Inbox items done; a new Notification about the subject brings it back.'
  },
  {
    name: 'markInboxUndone',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['inbox', 'undone'],
    tags: ['inbox'],
    summary: 'Put Inbox items marked done back in the Inbox.'
  },
  {
    name: 'snoozeInbox',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['inbox', 'snooze'],
    tags: ['inbox'],
    summary: 'Hide Inbox items until `until`, or until a new Notification about the subject.'
  },
  {
    name: 'unsnoozeInbox',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['inbox', 'unsnooze'],
    tags: ['inbox'],
    summary: 'Bring snoozed Inbox items back now.'
  },
  {
    name: 'unsubscribeFromTasks',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['inbox', 'unsubscribe'],
    tags: ['inbox'],
    summary: 'Stop these Tasks’ comments and state changes reaching your Inbox, by `taskIds`.'
  },
  {
    name: 'listRuns',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['runs', 'list'],
    tags: ['runs'],
    summary:
      'The Workspace’s top-level Runs, newest first, by `loop`, `states`, `teamId`, `task` (id or any key), `createdAfter`, `search` (words in the Task’s key or title, or the Loop), `limit` (1–100), `cursor` and `graph`: each with its Loop, Task, display state and, unless `graph` is false, mini graph and Step states, and `next` while more remain. `graph: false` builds no Run graph, so it is cheaper.'
  },
  {
    name: 'listTaskRuns',
    parameters: ['workspaceId', 'taskIdOrKey'],
    namespacePath: ['runs', 'forTask'],
    tags: ['runs'],
    summary:
      'The Runs of the Task an id or any key names, newest first: each with its Loop and Outcome, open Questions, artifacts and evidence count, and the Task’s ChangeRequests.'
  },
  {
    name: 'listLatestTaskRuns',
    parameters: ['workspaceId', 'taskIds'],
    namespacePath: ['runs', 'latestForTasks'],
    tags: ['runs'],
    summary:
      'The newest Run of each of these Tasks that has one, with its status, and `agent` while the Task has an unsettled Run: the most recently started one, with its Loop and display state.'
  },
  {
    name: 'listLatestLoopRuns',
    parameters: ['workspaceId', 'options'],
    namespacePath: ['runs', 'latestForLoops'],
    tags: ['runs'],
    summary:
      'The newest top-level Run of each Loop in `loops` that has one, in `teamId` when it names one: its id, `createdAt` and `startedAt`.'
  },
  {
    name: 'createTeamTaskForLoop',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['teamTasks', 'createForLoop'],
    tags: ['tasks'],
    summary:
      'Make a Task and hand it to `loop` in one call, as `teamTasks.assignLoop` does. The Task is always made: when the start is refused, the answer has `refused` with its reason instead of `started`, and the Loop can be assigned again later.',
    examples: [
      "await kitman.teamTasks.createForLoop('ws-1', { teamId: 'team-1', title: 'Show webhook retries', loop: 'build' })"
    ]
  },
  {
    name: 'assignTaskLoop',
    parameters: ['workspaceId', 'taskIdOrKey', 'input'],
    namespacePath: ['teamTasks', 'assignLoop'],
    tags: ['tasks'],
    summary:
      'Hand a Task to a Loop: start a Run of `loop` on the Task, owned by the caller, leaving its assignee as it is. Handing it to Build while the Task has an unsettled Build returns that Build with `reused` instead of a second; any other unsettled Run refuses it with `task_agent_active`, naming that Run when the caller can read it, so stop that Run with `runs.stop` first.',
    examples: ["await kitman.teamTasks.assignLoop('ws-1', 'KIT-42', { loop: 'build' })"]
  },
  {
    name: 'readTranscript',
    parameters: ['runId', 'stepAttemptId', ['options', false]],
    namespacePath: ['runs', 'transcript'],
    tags: ['runs'],
    summary:
      'A page of an agent StepAttempt’s Transcript: its normalized session events, oldest first, after the sequence number `after`, `limit` (1–100) at a time, with `next` while more remain; or the newest ones before `before`, with `previous` while older remain. Secrets are already redacted. Refused, with a reason, without access to the content of the Run’s repositories.'
  },
  {
    name: 'searchTranscripts',
    parameters: ['workspaceId', 'search'],
    namespacePath: ['transcripts', 'search'],
    tags: ['runs'],
    readOnly: true,
    summary:
      'Search the Workspace’s agent Transcripts for `q` (case-insensitive words), newest first, `limit` (1–50, default 20) at a time. Each hit names the Run, its Task, the Step and attempt, the agent, when it ran, the first matching entry’s `sequence` and an excerpt; `total` counts every match. Transcripts whose repositories the caller may not read never appear, not even in `total`.'
  },
  {
    name: 'listMarketplace',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['marketplace', 'list'],
    tags: ['marketplace'],
    readOnly: true,
    summary:
      'The Marketplace’s Kits, Loops and Kits, references to git or npm, each with its `status` in the Workspace or in `teamId`: `add`, `merge_request_open` with the configuration merge request’s `url`, or `added`. Filter with `q` (words) and `kind`.'
  },
  {
    name: 'addToMarketplace',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['marketplace', 'add'],
    tags: ['marketplace'],
    summary:
      'Add a Marketplace item to the Workspace, or to `teamId`. A Kit is assigned (to the Workspace, by an owner or admin) or attached to the Team now. A Loop or Kit opens one merge request on the configuration repository its layer was deployed from; it is `added` once a deploy holds every Loop it provides. Adding again returns the open merge request.'
  },
  {
    name: 'waitRun',
    parameters: ['runId', ['options', false]],
    namespacePath: ['runs', 'wait'],
    tags: ['runs'],
    summary:
      'Wait until the Run needs attention (an open Question) or settles; `until: finished` ignores Questions. Returns reason `timeout` after `timeoutSeconds` (at most 8); call again to keep waiting, or use the `wait_run` MCP tool to wait in one call.'
  },
  {
    name: 'answerRun',
    parameters: ['runId', 'input'],
    namespacePath: ['runs', 'answer'],
    tags: ['runs'],
    summary:
      'Answer the Run’s only open Question, or the one `question` names when several are open. An answer outside the offered options is refused and changes nothing.'
  },
  {
    name: 'listQuestionMessages',
    parameters: ['runId', 'questionId', ['options', false]],
    namespacePath: ['questions', 'messages'],
    tags: ['runs'],
    summary:
      'The conversation of a Question of the Run, oldest first: people’s replies and its asker’s, each naming the option it drafted. `nextCursor` reads the next page.'
  },
  {
    name: 'replyToQuestion',
    parameters: ['runId', 'questionId', 'input'],
    namespacePath: ['questions', 'reply'],
    tags: ['runs'],
    summary:
      'Reply to the Run that asked an open Question, without answering it. Only a person who may answer the Question may reply; an agent is refused, and so is a reply on a closed Question.'
  },
  {
    name: 'rateQuestion',
    parameters: ['questionId', 'input'],
    namespacePath: ['questions', 'rate'],
    tags: ['runs'],
    summary:
      'Rate an answered PM interruption, a Question a PM asked or handed on, as yours to decide (`mine: true`) or not; only the person it was addressed to, or who answered one a PM’s agent asked from its Step, may, and may change it.'
  },
  {
    name: 'undoAnswer',
    parameters: ['questionId'],
    namespacePath: ['questions', 'undoAnswer'],
    tags: ['runs'],
    summary:
      'Undo your pending undoable Inbox answer before its `settlesAt`. Refused with `AnswerSettled` after `settlesAt` or once settled.'
  },
  {
    name: 'listRunActions',
    parameters: ['runId'],
    namespacePath: ['runs', 'actions'],
    tags: ['runs'],
    summary:
      'What can be done with a Run now: stop, pause, resume, or the follow-up Loops its Loop offers once it settles.'
  },
  {
    name: 'listRunChildren',
    parameters: ['runId'],
    namespacePath: ['runs', 'children'],
    tags: ['runs'],
    summary:
      'The Run’s Child Runs, oldest first, each with its Loop, the Step that started it, its status and whether it is paused.'
  },
  {
    name: 'takeRunAction',
    parameters: ['runId', 'actionId', ['input', false]],
    namespacePath: ['runs', 'action'],
    tags: ['runs'],
    summary:
      'Take one of the Run’s actions by id; an offer starts its Loop with the Run’s Input and Task. An offered Build on a Task with an unsettled Build returns that Build with `reused` unless `fresh` is set. A Task with open blockers refuses an offer with `task_blocked` unless `overrideBlockers` is set.'
  },
  {
    name: 'pauseRun',
    parameters: ['runId'],
    namespacePath: ['runs', 'pause'],
    tags: ['runs'],
    // Resuming undoes it, as with stopRun, so it neither destroys nor waits for approval.
    destructive: false,
    approvalPolicy: { mode: 'none' },
    summary:
      'Hold an unsettled Run and its Child Runs: Runners are offered none of their work until `runs.resume`. Nothing is canceled, so a live agent finishes its Step and the Run keeps its context; steers queue meanwhile.'
  },
  { name: 'resumeRun', parameters: ['runId'], namespacePath: ['runs', 'resume'], tags: ['runs'] },
  {
    name: 'recoverRun',
    parameters: ['runId', 'input'],
    namespacePath: ['runs', 'recover'],
    tags: ['runs'],
    summary:
      'Drive a Run Kitman reported idle (`run.idle`) again from its last checkpoint, with the `reason` it records. Allowed to whoever may resume the Run. A Run something occupied since the report comes back `not_idle`, unchanged; a paused, failed or finished Run is refused: resume it instead.'
  },
  {
    name: 'openRunConversation',
    parameters: ['runId'],
    namespacePath: ['runs', 'converse', 'open'],
    tags: ['runs'],
    readOnly: true,
    summary:
      "Read the Run's open converse Step, as the person who started the Run: its prompt, Agent with its skills, Output schema, and whether a session holds a live lease. Anyone else is refused; a Run waiting on none is `no_open_conversation`."
  },
  {
    name: 'authorizeRunPorts',
    parameters: ['runId', 'input'],
    namespacePath: ['runs', 'ports'],
    tags: ['runs'],
    summary:
      "Authorize and audit listing, opening, or closing a loopback-forwarded TCP port in a Run's Environment on its Runner's machine. Only the personal Runner's owner, or a Workspace owner or admin for a shared Runner, is allowed."
  },
  {
    name: 'openRunTerminal',
    parameters: ['runId', 'input'],
    namespacePath: ['runs', 'openTerminal'],
    tags: ['runs'],
    summary:
      "Authorize, audit, and record in the Transcript opening a shell or attaching to the agent's terminal in a Run's Environment on its Runner's machine. Only the personal Runner's owner, or a Workspace owner or admin for a shared Runner, is allowed."
  },
  {
    name: 'claimRunConversation',
    parameters: ['runId', 'input'],
    namespacePath: ['runs', 'converse', 'claim'],
    tags: ['runs'],
    summary:
      'Claim the converse Step `input.step` for a session, as the person who started the Run: returns `{ lease, epoch, expiresAt, credential }`, the converse credential of the session, revoked by a takeover or when the lease ends. Refused with `conversation_attached` while a lease is live, unless `takeOver`, which fences out the old lease.'
  },
  {
    name: 'renewRunConversation',
    parameters: ['input'],
    namespacePath: ['runs', 'converse', 'renew'],
    tags: ['runs'],
    summary: 'Extend a live conversation `lease`; a taken-over or expired one is refused.'
  },
  {
    name: 'completeRunConversation',
    parameters: ['input'],
    namespacePath: ['runs', 'converse', 'complete'],
    tags: ['runs'],
    summary:
      "Settle the converse Step under the live `lease` with its `output`, which the Step's schema must match (a refused one keeps the lease), or with `ended: true`."
  },
  {
    name: 'endRunConversation',
    parameters: ['runId', 'input'],
    namespacePath: ['runs', 'converse', 'end'],
    tags: ['runs'],
    summary:
      'End the open converse Step `input.step` without an Output, as the person who started the Run, when no session holds a live lease.'
  },
  {
    name: 'steerRun',
    parameters: ['runId', 'input'],
    namespacePath: ['runs', 'steer'],
    tags: ['runs'],
    summary:
      'Send a note to the Run’s live agent Session, or queue it for the Run’s next agent Step. `target` says which; the note’s `delivery` is queued, delivered or failed, and `runs.show` lists each one.'
  },
  { name: 'stopRun', parameters: ['runId', 'idempotencyKey'], namespacePath: ['runs', 'stop'], tags: ['runs'] },
  {
    name: 'closeRun',
    parameters: ['runId', 'input'],
    namespacePath: ['runs', 'close'],
    tags: ['runs'],
    summary:
      'Close a top-level Run as complete or abandoned, with an optional reason; a Run still going is stopped first. A closed Run refuses resume, answers and steers.'
  },
  {
    name: 'runIntent',
    parameters: ['runId'],
    namespacePath: ['runs', 'intent'],
    tags: ['runs'],
    summary:
      'What the Run is held to: its Intent’s goal, doneWhen list, constraints and corrections switch, with every version.'
  },
  {
    name: 'amendRunIntent',
    parameters: ['runId', 'amendment'],
    namespacePath: ['runs', 'amendIntent'],
    tags: ['runs'],
    summary:
      'As the Run’s Delivery Owner, amend its Intent while it is going: `set_goal`, `add_constraint` (`rule:protected_paths:<glob>[,<glob>…]` spells a rule), `edit_constraint` by id to reword one, `remove_constraint` by id, or `set_corrections`. Each amendment is a new version.'
  },
  {
    name: 'runDrift',
    parameters: ['runId'],
    namespacePath: ['runs', 'drift'],
    tags: ['runs'],
    summary:
      'The Run’s Drift Reports (each constraint a check found it breaching, with the cited paths and every resolution) and the Step boundaries it was checked at.'
  },
  {
    name: 'dismissRunDrift',
    parameters: ['runId', 'constraintId', 'dismissal'],
    namespacePath: ['runs', 'dismissDrift'],
    tags: ['runs'],
    summary:
      'As the Run’s Delivery Owner, dismiss an open Drift Report you judge wrong, by its constraint id, with a `reason`; it stops counting as open.'
  },
  {
    name: 'listRunFiles',
    parameters: ['runId', ['options', false]],
    namespacePath: ['runs', 'files'],
    tags: ['runs'],
    summary:
      'The files the Run kept, with their maker, kind, size, SHA-256 and status; only their count without access to the content of the Run’s repositories.'
  },
  {
    name: 'runFileUrls',
    parameters: ['runId', 'request'],
    namespacePath: ['runs', 'fileUrls'],
    tags: ['runs'],
    summary:
      'Short-lived download links to available Run Files, by id, valid for 15 minutes. A link with `encoding: "zstd"` downloads the file as stored, framed zstd; read a text file’s content with `readFile`. Each call is audited.'
  },
  {
    name: 'readRunFile',
    parameters: ['runId', 'fileId', ['options', false]],
    namespacePath: ['runs', 'readFile'],
    tags: ['runs'],
    summary:
      'Read a text Run File, such as the `<check>.log` a failed check left, redacted: `length` bytes (64 KiB by default, at most 256 KiB) from `offset`, or the file’s end without one. Answers the file, the `offset` and `end` read, and the text. Each call is audited.'
  },
  {
    name: 'removeRunFile',
    parameters: ['runId', 'fileId', ['request', false]],
    namespacePath: ['runs', 'removeFile'],
    tags: ['runs'],
    summary:
      'Remove an available Run File for everyone, with an optional `note` saying why; the Run keeps who removed it and when, and Kitman deletes its bytes. Audited.'
  },
  {
    name: 'searchRunFiles',
    parameters: ['workspaceId', 'search'],
    namespacePath: ['runs', 'searchFiles'],
    tags: ['runs'],
    summary:
      'Search available text Run Files across Runs in the Workspace by text or regex, filtered by Task, Run, Loop, check name, status and time; returns file, line, byte offset and web link. A page holds `limit` matches (the deployment’s page size, 50 by default, without one) and stops early, with `stoppedBy`, once it has read as much as one request may; pass `nextCursor` as `cursor` to go on. Each call is audited.'
  },
  {
    name: 'listCheckTestFailures',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['runs', 'testFailures'],
    tags: ['runs'],
    summary:
      'Query failed tests across Runs from JUnit reports and check output: which tests failed, how often, since when, and links to recent Run Files.'
  },
  {
    name: 'listRunners',
    parameters: ['workspaceId'],
    namespacePath: ['runners', 'list'],
    tags: ['runners']
  },
  {
    name: 'getRunnerSummary',
    parameters: ['workspaceId'],
    namespacePath: ['runners', 'summary'],
    tags: ['runners'],
    summary:
      'How many of the Runners you can see are online, slowed, needing attention and offline, and the one line that says so.'
  },
  {
    name: 'listRunnerActivity',
    parameters: ['workspaceId'],
    namespacePath: ['runners', 'activity'],
    tags: ['runners'],
    summary: 'The work each Runner you can see is doing now, and how many slots it has.'
  },
  {
    name: 'listRunnerModels',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['runners', 'models'],
    tags: ['runners'],
    summary:
      'For each Harness, the union of models offered by online Runners eligible for the Workspace or `options.teamId`, with which Runners offer each model and where the list is unknown.'
  },
  {
    name: 'listModelProfiles',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['profiles', 'list'],
    tags: ['profiles'],
    summary:
      'List active Model Profiles for the Workspace, or with `options.teamId` the effective Profiles for that Team (Team shadows Workspace).'
  },
  {
    name: 'showModelProfile',
    parameters: ['workspaceId', 'name', ['options', false]],
    namespacePath: ['profiles', 'show'],
    tags: ['profiles'],
    readOnly: true,
    idempotent: true,
    summary: 'Show an active Model Profile by name. With `options.teamId`, a Team Profile shadows a Workspace Profile.'
  },
  {
    name: 'createModelProfile',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['profiles', 'create'],
    tags: ['profiles'],
    summary:
      'Create a Model Profile for the Workspace or `input.teamId`, write an immutable revision, and validate the launch model against online Runners.'
  },
  {
    name: 'updateModelProfile',
    parameters: ['workspaceId', 'name', 'input'],
    namespacePath: ['profiles', 'update'],
    tags: ['profiles'],
    summary:
      'Update an active Model Profile, write a new immutable revision, and validate the launch model against online Runners.'
  },
  {
    name: 'deleteModelProfile',
    parameters: ['workspaceId', 'name', ['options', false]],
    namespacePath: ['profiles', 'delete'],
    tags: ['profiles'],
    summary: 'Delete an active Model Profile by writing a deleted revision; prior revisions remain readable.'
  },
  {
    name: 'modelProfileHistory',
    parameters: ['workspaceId', 'name', ['options', false]],
    namespacePath: ['profiles', 'history'],
    tags: ['profiles'],
    readOnly: true,
    idempotent: true,
    summary: 'List all immutable revisions of an Owner Model Profile, including deleted Profiles.'
  },
  {
    name: 'restoreModelProfile',
    parameters: ['workspaceId', 'name', 'input'],
    namespacePath: ['profiles', 'restore'],
    tags: ['profiles'],
    summary: 'Restore a prior non-deleted revision of a Model Profile by writing a new restored revision.'
  },
  {
    name: 'listAgentRules',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['agentRules', 'list'],
    tags: ['agentRules'],
    readOnly: true,
    idempotent: true,
    summary: 'List active unconditional Agent Rules for the Workspace or `options.teamId` in position order.'
  },
  {
    name: 'showAgentRule',
    parameters: ['workspaceId', 'id', ['options', false]],
    namespacePath: ['agentRules', 'show'],
    tags: ['agentRules'],
    readOnly: true,
    idempotent: true,
    summary: 'Show an active Agent Rule by id for the Workspace or `options.teamId`.'
  },
  {
    name: 'createAgentRule',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['agentRules', 'create'],
    tags: ['agentRules'],
    summary:
      'Create an unconditional Agent Rule for the Workspace or `input.teamId`, checking referenced Model Profiles and writing revision 1.'
  },
  {
    name: 'updateAgentRule',
    parameters: ['workspaceId', 'id', 'input'],
    namespacePath: ['agentRules', 'update'],
    tags: ['agentRules'],
    summary:
      'Update an active Agent Rule and write a new immutable revision. Omitted `set` fields stay unchanged; pass null to clear a field.'
  },
  {
    name: 'deleteAgentRule',
    parameters: ['workspaceId', 'id', ['options', false]],
    namespacePath: ['agentRules', 'delete'],
    tags: ['agentRules'],
    summary: 'Delete an active Agent Rule by writing a deleted revision; prior revisions remain readable.'
  },
  {
    name: 'agentRuleHistory',
    parameters: ['workspaceId', 'id', ['options', false]],
    namespacePath: ['agentRules', 'history'],
    tags: ['agentRules'],
    readOnly: true,
    idempotent: true,
    summary: 'List all immutable revisions of an Owner Agent Rule, including deleted rules.'
  },
  {
    name: 'restoreAgentRule',
    parameters: ['workspaceId', 'id', 'input'],
    namespacePath: ['agentRules', 'restore'],
    tags: ['agentRules'],
    summary: 'Restore a prior non-deleted revision of an Agent Rule by writing a new restored revision.'
  },
  {
    name: 'reorderAgentRules',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['agentRules', 'reorder'],
    tags: ['agentRules'],
    summary: 'Reorder active Agent Rules for an Owner and write one reordered revision per moved rule.'
  },
  {
    name: 'listExperiments',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['experiments', 'list'],
    tags: ['experiments'],
    readOnly: true,
    idempotent: true,
    summary: 'List active (non-deleted) Experiments for the Workspace or `options.teamId`.'
  },
  {
    name: 'showExperiment',
    parameters: ['workspaceId', 'id', ['options', false]],
    namespacePath: ['experiments', 'show'],
    tags: ['experiments'],
    readOnly: true,
    idempotent: true,
    summary:
      'Show an active Experiment by id for the Workspace or `options.teamId`, including its Bonferroni `perInterval` error rate.'
  },
  {
    name: 'createExperiment',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['experiments', 'create'],
    tags: ['experiments'],
    summary:
      'Create a draft Experiment for the Workspace or `input.teamId`, storing `errorRate` explicitly (0.05 default: lower rate needs more clusters before any verdict, higher rate makes verdicts and Proposals more likely to be noise).'
  },
  {
    name: 'updateExperiment',
    parameters: ['workspaceId', 'id', 'input'],
    namespacePath: ['experiments', 'update'],
    tags: ['experiments'],
    summary:
      'Update a draft Experiment and write a new immutable revision. Running, stopped, and concluded Experiments cannot be edited.'
  },
  {
    name: 'deleteExperiment',
    parameters: ['workspaceId', 'id', ['options', false]],
    namespacePath: ['experiments', 'delete'],
    tags: ['experiments'],
    summary: 'Delete a draft Experiment while keeping its revision history readable.'
  },
  {
    name: 'experimentHistory',
    parameters: ['workspaceId', 'id', ['options', false]],
    namespacePath: ['experiments', 'history'],
    tags: ['experiments'],
    readOnly: true,
    idempotent: true,
    summary: 'List all immutable revisions of an Owner Experiment, including deleted drafts.'
  },
  {
    name: 'startExperiment',
    parameters: ['workspaceId', 'id', ['input', false]],
    namespacePath: ['experiments', 'start'],
    tags: ['experiments'],
    summary:
      'Start a draft Experiment under a per-Owner lock: refuses overlapping running Experiments in the same Owner and pins referenced Model Profiles to their current revisions.'
  },
  {
    name: 'stopExperiment',
    parameters: ['workspaceId', 'id', ['input', false]],
    namespacePath: ['experiments', 'stop'],
    tags: ['experiments'],
    summary: 'Stop a running Experiment and write a stopped revision.'
  },
  {
    name: 'proposeExperiment',
    parameters: ['workspaceId', 'id', 'input'],
    namespacePath: ['experiments', 'propose'],
    tags: ['experiments'],
    summary:
      'Open a model_profile, agent_rule, or classifier Proposal by hand for the named arm of an Experiment. When the arm does not qualify, the Proposal body says so and names the disqualifying measures.'
  },
  {
    name: 'listClassifiers',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['classifiers', 'list'],
    tags: ['classifiers'],
    readOnly: true,
    idempotent: true,
    summary:
      'List active Classifiers for the Workspace, or with `options.teamId` the effective Classifiers for that Team (Team shadows Workspace).'
  },
  {
    name: 'showClassifier',
    parameters: ['workspaceId', 'name', ['options', false]],
    namespacePath: ['classifiers', 'show'],
    tags: ['classifiers'],
    readOnly: true,
    idempotent: true,
    summary:
      'Show an active Classifier by name. With `options.teamId`, a Team Classifier shadows a Workspace Classifier.'
  },
  {
    name: 'createClassifier',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['classifiers', 'create'],
    tags: ['classifiers'],
    summary:
      'Create a Classifier for the Workspace or `input.teamId` and write an immutable revision. Refuses tags outside the closed set, one-cardinality entries with != 1 tag, predicates reading tag.* Facts, or out-of-range agreementErrorRate. A new model stage defaults to shadow and starts a shadow agreement Experiment (default errorRate 0.05).'
  },
  {
    name: 'updateClassifier',
    parameters: ['workspaceId', 'name', 'input'],
    namespacePath: ['classifiers', 'update'],
    tags: ['classifiers'],
    summary:
      'Update an active Classifier and write a new immutable revision. Validates the merged definition against the closed tag set, cardinality, no-tag.* Fact rules, and agreementErrorRate range. Adding a model stage or changing its inputs sets it to shadow and starts an agreement Experiment unless mode is explicitly set to live in the same edit.'
  },
  {
    name: 'deleteClassifier',
    parameters: ['workspaceId', 'name', ['options', false]],
    namespacePath: ['classifiers', 'delete'],
    tags: ['classifiers'],
    summary: 'Delete an active Classifier by writing a deleted revision; prior revisions remain readable.'
  },
  {
    name: 'classifierHistory',
    parameters: ['workspaceId', 'name', ['options', false]],
    namespacePath: ['classifiers', 'history'],
    tags: ['classifiers'],
    readOnly: true,
    idempotent: true,
    summary: 'List all immutable revisions of an Owner Classifier, including deleted Classifiers.'
  },
  {
    name: 'restoreClassifier',
    parameters: ['workspaceId', 'name', 'input'],
    namespacePath: ['classifiers', 'restore'],
    tags: ['classifiers'],
    summary: 'Restore a prior non-deleted revision of a Classifier by writing a new restored revision.'
  },
  {
    name: 'taskClassifierTags',
    parameters: ['workspaceId', 'taskId'],
    namespacePath: ['classifiers', 'tags'],
    tags: ['classifiers'],
    readOnly: true,
    idempotent: true,
    summary:
      'Read each effective Classifier for a Task Team with its human-stage result (correction or labels, marking invalid corrections outdated), latest readable stored model result (stale if head or revision moved), tentative tags, and deciding stage.'
  },
  {
    name: 'correctTaskClassifierTags',
    parameters: ['workspaceId', 'taskId', 'input'],
    namespacePath: ['classifiers', 'correct'],
    tags: ['classifiers'],
    summary:
      'Set, replace, or clear (tags: null) a human Classifier tag correction on a Task while keeping correction history. Refuses tags outside the closed tag set or multiple tags for a one-cardinality Classifier.'
  },
  {
    name: 'listForegroundRunners',
    parameters: ['teamId'],
    namespacePath: ['runners', 'listForeground'],
    tags: ['runners'],
    summary: 'List only the authenticated owner-attributed personal runners discoverable for foreground work in a Team.'
  },
  {
    name: 'rescopeRunner',
    parameters: ['runnerId', 'input'],
    namespacePath: ['runners', 'rescope'],
    tags: ['runners'],
    approvalPolicy: {
      mode: 'pause',
      category: 'authority',
      reason: 'This operation changes the ownership and scheduling scope of an Runner.'
    }
  },
  {
    name: 'updateRunner',
    parameters: ['runnerId', 'input'],
    namespacePath: ['runners', 'update'],
    tags: ['runners'],
    summary:
      "Rename a Runner, or turn its automatic updates on or off: a personal Runner's owner, or a Workspace admin."
  },
  {
    name: 'getRunner',
    parameters: ['runnerId'],
    namespacePath: ['runners', 'get'],
    tags: ['runners'],
    summary: 'Show one Runner and its state: to its operators, or to the Runner itself.'
  },
  {
    name: 'requestRunnerUpdate',
    parameters: ['runnerId'],
    namespacePath: ['runners', 'requestUpdate'],
    tags: ['runners'],
    summary:
      "Tell a Runner to update to the version this control plane serves: a personal Runner's owner, or a Workspace admin. One without automatic updates stops taking work and drains first; one with them, or already draining, switches at once, and its running work goes back to the queue."
  },
  {
    name: 'drainRunner',
    parameters: ['runnerId'],
    namespacePath: ['runners', 'drain'],
    tags: ['runners'],
    summary:
      "Tell a container Runner to drain and exit so its pod can be replaced from a new image: a personal Runner's owner, or a Workspace admin. It stops taking new work, finishes its work in flight, ends its Environments, and exits."
  },
  {
    name: 'removeRunner',
    parameters: ['runnerId'],
    namespacePath: ['runners', 'remove'],
    tags: ['runners'],
    destructive: true,
    summary:
      "Remove a Runner's registration so Kitman sends it no more work: a personal Runner's owner, or a Workspace admin.",
    approvalPolicy: {
      mode: 'pause',
      category: 'authority',
      reason: 'This operation removes a Runner and stops work going to it.'
    }
  },
  {
    name: 'updateRunnerSettings',
    parameters: ['runnerId', 'input'],
    namespacePath: ['runners', 'updateSettings'],
    tags: ['runners'],
    summary:
      "Change a Runner's concurrency (1 or more), verification concurrency (auto or 1 or more), priority (normal or background), sandbox (srt, docker, vm or host), a sandbox for checks alone (checkSandbox; null follows sandbox), Docker image, check hosts, check images, or how much of its machine it may use: memoryGib and cpuCores (each auto or a number from 1; they change nothing about what it starts yet), previousHarnesses (the Harnesses whose previous pinned version its Environments get), or environmentDiskGib (the disk its Environments' snapshots, images and Harnesses may take together: auto, a third of the disk, or a number of GiB from 20); each change is recorded. A personal Runner's owner, or a Workspace admin. `host` takes the machine's own consent.",
    approvalPolicy: {
      mode: 'pause',
      category: 'authority',
      reason: "This operation changes a Runner's sandbox, the hosts its checks may reach, or the images it runs."
    }
  },
  {
    name: 'listRunnerSettingsHistory',
    parameters: ['runnerId'],
    namespacePath: ['runners', 'settingsHistory'],
    tags: ['runners'],
    summary: "Each change to a Runner's settings, newest first: who made it, when, and the old and new value."
  },
  {
    name: 'listRunnerSizes',
    parameters: ['runnerId'],
    namespacePath: ['runners', 'sizes'],
    tags: ['runners'],
    summary:
      'What a Runner expects work to need, by repository and kind of work or check: how many sizes it learned from, the expected memory, cores and duration, and the highest seen. Only repositories you may read.'
  },
  {
    name: 'getRunnerEnvironments',
    parameters: ['runnerId', ['options', false]],
    namespacePath: ['runners', 'environments'],
    tags: ['runners'],
    summary:
      "How many of a Runner's Environments were lost, by reason, over its last 200 Runs that used `vm`; with `options.since`, an ISO timestamp, over every such Run that began after it."
  },
  {
    name: 'getRunnerRoom',
    parameters: ['runnerId', ['options', false]],
    namespacePath: ['runners', 'room'],
    tags: ['runners'],
    summary:
      'Compares what `auto` would have started against what the set numbers started on a Runner over the last 7 days (or up to 30 with `options.days`). Does not play on what would have followed from starting earlier. Work you may not see is counted, not named.'
  },
  {
    name: 'setRunnerDefaultHarness',
    parameters: ['runnerId', 'input'],
    namespacePath: ['runners', 'setDefaultHarness'],
    tags: ['runners'],
    summary: 'Choose the Harness a Runner launches Agents that name none on; null goes back to the first it offers.'
  },
  {
    name: 'addRunnerTeamGrant',
    parameters: ['runnerId', 'input'],
    namespacePath: ['runners', 'addTeamGrant'],
    tags: ['runners'],
    approvalPolicy: {
      mode: 'pause',
      category: 'authority',
      reason: 'This operation changes an Runner selected-Team grant.'
    }
  },
  {
    name: 'listRunnerTeamGrants',
    parameters: ['runnerId'],
    namespacePath: ['runners', 'listTeamGrants'],
    tags: ['runners']
  },
  {
    name: 'removeRunnerTeamGrant',
    parameters: ['runnerId', 'teamId'],
    namespacePath: ['runners', 'removeTeamGrant'],
    tags: ['runners'],
    destructive: true,
    approvalPolicy: {
      mode: 'pause',
      category: 'authority',
      reason: 'This operation removes an Runner selected-Team grant.'
    }
  },
  {
    name: 'listRunnerEmbedders',
    parameters: ['runnerId'],
    namespacePath: ['runners', 'listEmbedders'],
    tags: ['runners'],
    summary:
      "Each replica's reported embedders, with status, reason, route, and whether the replica is online by the heartbeat staleness rule."
  },
  {
    name: 'listRunnerHarnessHolds',
    parameters: ['runnerId'],
    namespacePath: ['runners', 'listHarnessHolds'],
    tags: ['runners']
  },
  {
    name: 'clearRunnerHarnessHold',
    parameters: ['runnerId', 'harness'],
    namespacePath: ['runners', 'clearHarnessHold'],
    tags: ['runners']
  },
  {
    name: 'listRunnerLogins',
    parameters: ['runnerId'],
    namespacePath: ['runners', 'listLogins'],
    tags: ['runners'],
    summary:
      "The subscription logins a personal Runner's machine keeps: the kind of each and when its owner accepted its risk, never the login."
  },
  {
    name: 'setRunnerLogin',
    parameters: ['runnerId', 'harness', 'input'],
    namespacePath: ['runners', 'setLogin'],
    tags: ['runners'],
    summary:
      'Record that your personal Runner keeps your subscription login. `kitman runner login add` on its machine does this once you accept the risk; it never sends the login.',
    approvalPolicy: {
      mode: 'pause',
      category: 'authority',
      reason: 'This operation records that a person accepted what a subscription login on their Runner risks.'
    }
  },
  {
    name: 'removeRunnerLogin',
    parameters: ['runnerId', 'harness'],
    namespacePath: ['runners', 'removeLogin'],
    tags: ['runners'],
    summary:
      "Forget that your personal Runner keeps your subscription login. `kitman runner login remove` on its machine does this and deletes the login's file.",
    destructive: true,
    approvalPolicy: {
      mode: 'pause',
      category: 'authority',
      reason: "This operation removes the record of a Runner's subscription login."
    }
  },
  {
    name: 'attachRunnerWorkspace',
    parameters: ['runnerId', 'input'],
    namespacePath: ['runners', 'attachWorkspace'],
    tags: ['runners'],
    summary:
      'Attach your personal Runner to another Workspace you are a member of, so it also works there for the Teams you can read.',
    approvalPolicy: {
      mode: 'pause',
      category: 'authority',
      reason: 'This operation lets a personal Runner take work in another Workspace.'
    }
  },
  {
    name: 'listRunnerWorkspaceAttachments',
    parameters: ['runnerId'],
    namespacePath: ['runners', 'listWorkspaceAttachments'],
    tags: ['runners']
  },
  {
    name: 'detachRunnerWorkspace',
    parameters: ['runnerId', 'workspaceId'],
    namespacePath: ['runners', 'detachWorkspace'],
    tags: ['runners'],
    destructive: true,
    approvalPolicy: {
      mode: 'pause',
      category: 'authority',
      reason: 'This operation stops a personal Runner taking new work in another Workspace.'
    }
  },
  {
    name: 'listRunnerControlCommands',
    parameters: ['runnerId', 'input'],
    namespacePath: ['runners', 'listControlCommands'],
    tags: ['runners'],
    summary: 'Read durable control commands for an authorized Run or Task.'
  },
  {
    name: 'registerRunner',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['runners', 'register'],
    tags: ['runners']
  },
  {
    name: 'getRunnerFlightDeck',
    parameters: ['workspaceId', ['input', false]],
    namespacePath: ['runners', 'flightDeck'],
    tags: ['runners']
  },
  {
    name: 'provisionRunnerCredential',
    parameters: ['runnerId', 'input'],
    namespacePath: ['runners', 'provisionCredential'],
    tags: ['runners'],
    summary: 'Provision the public Agent Auth key for a registered Runner.',
    approvalPolicy: {
      mode: 'pause',
      category: 'authority',
      reason: 'This operation binds an Agent Auth credential to a runner host.'
    }
  },
  {
    name: 'heartbeatRunner',
    parameters: ['runnerId', 'input'],
    namespacePath: ['runners', 'heartbeat'],
    tags: ['runners']
  },
  {
    name: 'listRunnerReplicas',
    parameters: ['runnerId'],
    namespacePath: ['runnerReplicas', 'list'],
    tags: ['runner-replicas']
  },
  {
    name: 'registerRunnerReplica',
    parameters: ['runnerId', 'input'],
    namespacePath: ['runnerReplicas', 'register'],
    tags: ['runner-replicas']
  },
  {
    name: 'heartbeatRunnerReplica',
    parameters: ['runnerId', 'replicaId', 'input'],
    namespacePath: ['runnerReplicas', 'heartbeat'],
    tags: ['runner-replicas']
  },
  {
    name: 'stopRunnerReplica',
    parameters: ['runnerId', 'replicaId'],
    namespacePath: ['runnerReplicas', 'stop'],
    tags: ['runner-replicas']
  },
  {
    name: 'claimRunnerWorkUnit',
    parameters: ['runnerId', 'input'],
    namespacePath: ['runnerWorkUnits', 'claim'],
    tags: ['runner-work-units']
  },
  {
    name: 'heartbeatRunnerWorkUnit',
    parameters: ['runnerId', 'input'],
    namespacePath: ['runnerWorkUnits', 'heartbeat'],
    tags: ['runner-work-units']
  },
  {
    name: 'completeRunnerWorkUnit',
    parameters: ['runnerId', 'input'],
    namespacePath: ['runnerWorkUnits', 'complete'],
    tags: ['runner-work-units']
  },
  {
    name: 'releaseRunnerWorkUnit',
    parameters: ['runnerId', 'input'],
    namespacePath: ['runnerWorkUnits', 'release'],
    tags: ['runner-work-units']
  },
  {
    name: 'listTasks',
    parameters: ['teamId', ['options', false]],
    namespacePath: ['tasks', 'list'],
    tags: ['tasks']
  },
  {
    name: 'searchArtifacts',
    parameters: ['teamId', 'input'],
    namespacePath: ['artifacts', 'search'],
    tags: ['runs'],
    summary: "Full-text search over the Team's Run artifacts: plans, findings, conclusions and notes."
  },
  { name: 'getTask', parameters: ['taskId'], namespacePath: ['tasks', 'get'], tags: ['tasks'] },
  {
    name: 'getTaskEvidence',
    parameters: ['taskId'],
    namespacePath: ['tasks', 'getEvidence'],
    tags: ['tasks'],
    summary:
      "A Task's evidence: its Run Files, or only how many there are to a reader who may not see the filing Run's Transcript."
  },
  { name: 'listTaskMembers', parameters: ['taskId'], namespacePath: ['taskMembers', 'list'], tags: ['task-members'] },
  {
    name: 'addTaskMember',
    parameters: ['taskId', 'input'],
    namespacePath: ['taskMembers', 'add'],
    tags: ['task-members']
  },
  {
    name: 'removeTaskMember',
    parameters: ['taskId', 'memberId'],
    namespacePath: ['taskMembers', 'remove'],
    tags: ['task-members']
  },
  {
    name: 'listWorkFollows',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['following', 'list'],
    tags: ['following']
  },
  {
    name: 'followWork',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['following', 'follow'],
    tags: ['following'],
    idempotent: true
  },
  {
    name: 'unfollowWork',
    parameters: ['workspaceId', 'followId'],
    namespacePath: ['following', 'unfollow'],
    tags: ['following'],
    idempotent: true
  },
  {
    name: 'listTaskThreadEntries',
    parameters: ['taskId', ['options', false]],
    namespacePath: ['taskThread', 'listEntries'],
    tags: ['task-thread']
  },
  {
    name: 'createTaskThreadEntry',
    parameters: ['taskId', 'input'],
    namespacePath: ['taskThread', 'createEntry'],
    tags: ['task-thread']
  },
  {
    name: 'answerTaskQuestion',
    parameters: ['taskId', 'input'],
    namespacePath: ['taskThread', 'answerQuestion'],
    tags: ['task-thread']
  },
  {
    name: 'listTaskDependencies',
    parameters: ['taskId'],
    namespacePath: ['taskDependencies', 'list'],
    tags: ['task-dependencies']
  },
  {
    name: 'getTaskExecutionRecord',
    parameters: ['taskId', ['options', false]],
    namespacePath: ['tasks', 'getExecutionRecord'],
    tags: ['tasks'],
    summary: 'Read the redacted, cursor-paginated execution record for a Task.'
  },
  {
    name: 'listTaskStepAttempts',
    parameters: ['taskId'],
    namespacePath: ['tasks', 'listStepAttempts'],
    tags: ['step-attempts']
  },
  {
    name: 'listQuestions',
    parameters: ['taskId'],
    namespacePath: ['tasks', 'listQuestions'],
    tags: ['questions']
  },
  {
    name: 'answerQuestion',
    parameters: ['taskId', 'questionId', 'input'],
    namespacePath: ['tasks', 'answerQuestion'],
    tags: ['questions'],
    idempotent: true
  },
  { name: 'listTaskLinks', parameters: ['taskId'], namespacePath: ['taskLinks', 'list'], tags: ['task-links'] },
  {
    name: 'createTaskLink',
    parameters: ['taskId', 'input'],
    namespacePath: ['taskLinks', 'create'],
    tags: ['task-links']
  },
  {
    name: 'deleteTaskLink',
    parameters: ['linkId'],
    namespacePath: ['taskLinks', 'delete'],
    tags: ['task-links'],
    approvalPolicy: { mode: 'none' }
  },
  {
    name: 'createTaskAssetUpload',
    parameters: ['taskId', 'input'],
    namespacePath: ['assets', 'createTaskUpload'],
    tags: ['assets']
  },
  {
    name: 'listTaskAssets',
    parameters: ['taskId', ['options', false]],
    namespacePath: ['assets', 'listForTask'],
    tags: ['assets']
  },
  {
    name: 'completeTaskAssetUpload',
    parameters: ['assetId'],
    namespacePath: ['assets', 'completeTaskUpload'],
    tags: ['assets']
  },
  {
    name: 'getTaskAssetDownloadUrl',
    parameters: ['assetId'],
    namespacePath: ['assets', 'getTaskDownloadUrl'],
    tags: ['assets']
  },
  { name: 'deleteTaskAsset', parameters: ['assetId'], namespacePath: ['assets', 'deleteTaskAsset'], tags: ['assets'] },
  {
    name: 'listMemories',
    parameters: ['workspaceId', ['options', false]],
    namespacePath: ['memories', 'list'],
    tags: ['memories']
  },
  { name: 'getMemory', parameters: ['memoryId'], namespacePath: ['memories', 'get'], tags: ['memories'] },
  {
    name: 'createMemory',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['memories', 'create'],
    tags: ['memories'],
    summary:
      'Write Memory about a scope, or a Vision or Mission by `visionId` or `missionId`: accepted at once for its reviewers, otherwise proposed, or `already_proposed` with nothing stored when an open proposal about that Vision or Mission says the same.'
  },
  {
    name: 'proposeMemory',
    parameters: ['workspaceId', 'input'],
    namespacePath: ['memories', 'propose'],
    tags: ['memories']
  },
  {
    name: 'editMemory',
    parameters: ['memoryId', 'input'],
    namespacePath: ['memories', 'edit'],
    tags: ['memories'],
    summary:
      'Change the `content` of proposed Memory before it is reviewed, or of accepted Memory about a Vision or Mission; its reviewers only.'
  },
  { name: 'approveMemory', parameters: ['memoryId'], namespacePath: ['memories', 'approve'], tags: ['memories'] },
  { name: 'rejectMemory', parameters: ['memoryId'], namespacePath: ['memories', 'reject'], tags: ['memories'] },
  { name: 'deprecateMemory', parameters: ['memoryId'], namespacePath: ['memories', 'deprecate'], tags: ['memories'] },
  {
    name: 'withdrawMemory',
    parameters: ['memoryId'],
    namespacePath: ['memories', 'withdraw'],
    tags: ['memories'],
    summary: 'Withdraw your own proposed Memory, deleting it; its author only.',
    destructive: true,
    approvalPolicy: {
      mode: 'pause',
      category: 'destructive',
      reason: 'This operation permanently deletes a proposed Memory.'
    }
  },
  { name: 'createSession', parameters: ['taskId', 'input'], namespacePath: ['sessions', 'create'], tags: ['sessions'] },
  { name: 'listSessions', parameters: ['taskId'], namespacePath: ['sessions', 'listForTask'], tags: ['sessions'] },
  {
    name: 'recordSessionUpdate',
    parameters: ['sessionId', 'input'],
    namespacePath: ['sessions', 'recordUpdate'],
    tags: ['sessions']
  },
  {
    name: 'listSessionUpdates',
    parameters: ['sessionId'],
    namespacePath: ['sessions', 'listUpdates'],
    tags: ['sessions']
  },
  { name: 'endSession', parameters: ['sessionId', 'input'], namespacePath: ['sessions', 'end'], tags: ['sessions'] },
  {
    name: 'createContextPack',
    parameters: ['taskId', ['input', false]],
    namespacePath: ['contextPacks', 'generate'],
    tags: ['context-packs'],
    examples: [
      "await kitman.contextPacks.generate({ taskId: 'task-1' })",
      "await kitman.contextPacks.generate({ taskId: 'task-1', input: { mode: 'implementation' } })"
    ]
  },
  {
    name: 'getContextPack',
    parameters: ['contextPackId'],
    namespacePath: ['contextPacks', 'getSnapshot'],
    tags: ['context-packs']
  },
  {
    name: 'getLatestContextPack',
    parameters: ['taskId', ['options', false]],
    namespacePath: ['contextPacks', 'getLatest'],
    tags: ['context-packs'],
    examples: [
      "await kitman.contextPacks.getLatest({ taskId: 'task-1' })",
      "await kitman.contextPacks.getLatest({ taskId: 'task-1', options: { mode: 'review' } })"
    ]
  },
  {
    name: 'getContextPackRetrievalRef',
    parameters: ['contextPackId', 'ref'],
    namespacePath: ['contextPacks', 'getRetrievalRef'],
    tags: ['context-packs']
  }
]

export const publicOperationDescriptors: readonly KitmanOperationDescriptor[] = createOperationDescriptors()

export const publicOperationDescriptorByName = new Map(
  publicOperationDescriptors.map(operation => [operation.name, operation])
)
