import * as RuntimeType from '@kitman/core/runtime-type'
import { describe, expect, test } from '@effect/vitest'
import { KitmanClient } from './client'
import { generatedPublicOperationDescriptors } from './operation-descriptors.generated'
import { generatedOpenApiOperationContracts, generatedOpenApiSchemas } from './openapi-operation-contracts.generated'
import { missingGeneratedContracts, publicOperationDescriptors } from './operations'

describe('public SDK operation descriptors', () => {
  test('has a generated OpenAPI contract for every SDK operation', () => {
    expect(missingGeneratedContracts()).toEqual([])
  })

  test('cover every public KitmanClient method', () => {
    const clientMethods = Object.getOwnPropertyNames(KitmanClient.prototype)
      .filter(name => name !== 'constructor' && name !== 'run')
      .sort()

    const descriptorMethods = publicOperationDescriptors.map(operation => operation.sdk.method).sort()

    expect(descriptorMethods).toEqual(clientMethods)
  })

  test('lets proposals.approve name the revision the person reviewed', () => {
    const approve = generatedOpenApiOperationContracts.approveProposal

    expect(approve && generatedOpenApiSchemas[approve.inputSchemaId]).toMatchObject({
      required: ['proposalId'],
      properties: { input: { properties: { revisionId: { type: 'string' } } } }
    })
  })

  test('provide unique operation names and namespace paths', () => {
    expect(new Set(publicOperationDescriptors.map(operation => operation.name)).size).toBe(
      publicOperationDescriptors.length
    )
    expect(new Set(publicOperationDescriptors.map(operation => operation.namespacePath.join('.'))).size).toBe(
      publicOperationDescriptors.length
    )
  })

  test('commits generated descriptor artifacts for reviewability', () => {
    expect(generatedPublicOperationDescriptors).toBe(publicOperationDescriptors)
  })

  test('never wraps a parameter in an object holding only that parameter', () => {
    const wrapped = publicOperationDescriptors.flatMap(operation => {
      const { $defs: definitions, properties } = operation.inputSchema

      return Object.entries(RuntimeType.isJsonObject(properties) ? properties : {}).flatMap(([name, schema]) => {
        const resolved = resolveRef(schema, definitions)
        const fields = RuntimeType.isJsonObject(resolved) ? resolved.properties : undefined

        return RuntimeType.isJsonObject(fields) && Object.keys(fields).join() === name
          ? [`${operation.name}.${name}`]
          : []
      })
    })

    expect(wrapped).toEqual([])
  })

  test('gives query parameters the type the SDK method takes', () => {
    const inputSchema = (name: string) => publicOperationDescriptors.find(item => item.name === name)?.inputSchema

    expect(inputSchema('listLatestTaskRuns')).toMatchObject({
      required: ['workspaceId', 'taskIds'],
      properties: { taskIds: { type: 'array', items: { type: 'string' } } }
    })
    expect(inputSchema('listForgeRepositories')).toMatchObject({
      required: ['workspaceId', 'connectionId'],
      properties: { page: { type: 'number' } }
    })

    for (const [name, flag] of [
      ['listReleases', 'prereleases'],
      ['listTriage', 'includeSnoozed'],
      ['listKitInstalls', 'me'],
      ['reportAgents', 'exact']
    ] as const)
      expect(inputSchema(name)).toMatchObject({
        properties: { options: { properties: { [flag]: { type: 'boolean' } } } }
      })

    const reportAgents = publicOperationDescriptors.find(item => item.name === 'reportAgents')

    expect(reportAgents?.readOnly).toBe(true)
    expect(publicOperationDescriptors.find(item => item.name === 'listProgramAgents')).toMatchObject({
      readOnly: true,
      idempotent: true
    })
    expect(publicOperationDescriptors.find(item => item.name === 'resolvedAgent')).toMatchObject({
      namespacePath: ['agents', 'resolved'],
      readOnly: true,
      idempotent: true
    })
    expect(publicOperationDescriptors.find(item => item.name === 'resolveAgent')).toMatchObject({
      namespacePath: ['agents', 'resolve'],
      readOnly: true,
      idempotent: true
    })
    expect(reportAgents?.inputSchema).toMatchObject({
      properties: {
        options: {
          properties: {
            by: { type: 'array', items: { type: 'string', enum: ['agent', 'harness', 'model', 'effort'] } }
          }
        }
      }
    })
  })

  test('exposes follow pagination in the generated SDK contract', () => {
    const descriptor = publicOperationDescriptors.find(operation => operation.name === 'listWorkFollows')

    expect(descriptor?.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        workspaceId: { type: 'string' },
        options: {
          type: 'object',
          properties: {
            limit: { anyOf: expect.arrayContaining([expect.objectContaining({ type: 'number' })]), multipleOf: 1 },
            cursor: { type: 'string' }
          }
        }
      }
    })
    expect(descriptor?.outputSchema).toMatchObject({
      type: 'object',
      properties: { items: { type: 'array' }, pageInfo: expect.any(Object) }
    })
  })

  test('include generated Code Mode shape and approval metadata', () => {
    const descriptor = publicOperationDescriptors.find(operation => operation.name === 'listTasks')

    expect(descriptor?.inputTypeScript).toContain('teamId')
    expect(RuntimeType.kindOf(descriptor?.outputTypeScript)).toBe('string')
    expect(descriptor).toMatchObject({
      typeScriptDefinitions: {},
      readOnly: true,
      idempotent: true,
      destructive: false,
      approvalPolicy: { mode: 'none' }
    })
  })

  test('exposes canonical ChangeRequest delivery operations to Code Mode', () => {
    const create = publicOperationDescriptors.find(operation => operation.name === 'createChangeRequest')
    const list = publicOperationDescriptors.find(operation => operation.name === 'listChangeRequests')

    expect(create).toMatchObject({
      namespacePath: ['changeRequests', 'create'],
      sdk: {
        parameters: [
          { name: 'teamId', required: true },
          { name: 'input', required: true }
        ]
      }
    })
    expect(list).toMatchObject({
      namespacePath: ['changeRequests', 'list'],
      readOnly: true,
      sdk: {
        parameters: [
          { name: 'teamId', required: true },
          { name: 'options', required: false }
        ]
      }
    })
  })

  test('derive direct SDK operation contracts from the real OpenAPI graph', () => {
    const descriptor = publicOperationDescriptors.find(operation => operation.name === 'listTasks')

    expect(Object.keys(generatedOpenApiOperationContracts)).toEqual(
      expect.arrayContaining(publicOperationDescriptors.map(operation => operation.name))
    )
    expect(descriptor?.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        teamId: { type: 'string' },
        options: {
          type: 'object',
          properties: {
            limit: { minimum: 1, maximum: 100 },
            cursor: { type: 'string' }
          }
        }
      }
    })
    expect(descriptor?.outputSchema).toMatchObject({
      type: 'object',
      properties: {
        items: { type: 'array' },
        nextCursor: { type: 'string' }
      }
    })
    expect(descriptor?.inputTypeScript).toContain('teamId: string')
    expect(descriptor?.inputTypeScript).not.toContain('unknown')
    expect(descriptor?.outputTypeScript).toContain('items:')
  })

  test('renders a dependentRequired field as needing the fields it depends on', () => {
    const descriptor = publicOperationDescriptors.find(operation => operation.name === 'editTeamTask')

    expect(descriptor?.inputTypeScript).toContain(
      'input: ({ title?: string; description?: string; expectedRevision?: number; acceptanceCriteria?: string[]; promise?: string; outOfScope?: string[]; domain?: "frontend" | "design" | "backend" | "devops" | "performance" | "general" | null } & ({ description?: undefined } | { expectedRevision: number }) & ({ acceptanceCriteria?: undefined } | { expectedRevision: number }))'
    )
  })

  test('requires every SDK operation, including convenience adapters, to be OpenAPI-derived', () => {
    const uncovered = publicOperationDescriptors
      .map(operation => operation.name)
      .filter(name => !(name in generatedOpenApiOperationContracts))

    expect(uncovered).toEqual([])
  })

  test('requires approval metadata for risky operations', () => {
    expect(publicOperationDescriptors.find(operation => operation.name === 'deleteSecret')).toMatchObject({
      destructive: true,
      approvalPolicy: { mode: 'pause', category: 'destructive' }
    })
    expect(publicOperationDescriptors.find(operation => operation.name === 'approveProposal')).toMatchObject({
      approvalPolicy: { mode: 'pause', category: 'governance' }
    })
    expect(publicOperationDescriptors.find(operation => operation.name === 'deleteTaskLink')).toMatchObject({
      destructive: true,
      approvalPolicy: { mode: 'none' }
    })
  })

  // Every operation that pauses for approval, so a new or renamed operation's policy is a reviewed change.
  test('pauses exactly the operations that destroy, govern, or change who reaches what', () => {
    expect(
      Object.fromEntries(
        publicOperationDescriptors.flatMap(operation =>
          operation.approvalPolicy.mode === 'none' ? [] : [[operation.name, operation.approvalPolicy.category]]
        )
      )
    ).toEqual({
      createWorkspace: 'authority',
      updateWorkspace: 'authority',
      withdrawMemory: 'destructive',
      mintPairingCode: 'authority',
      redeemPairingCode: 'authority',
      completeGithubConnection: 'authority',
      completeGitlabConnection: 'authority',
      connectForgeWithToken: 'authority',
      createTeam: 'authority',
      updateTeam: 'authority',
      joinTeam: 'authority',
      addTeamMember: 'authority',
      removeTeamMember: 'authority',
      deleteWorkflowState: 'destructive',
      deleteTriageRule: 'destructive',
      unassignTeamTask: 'destructive',
      deleteTaskTemplate: 'destructive',
      deleteLabel: 'destructive',
      deleteMission: 'destructive',
      deleteMilestone: 'destructive',
      deleteVision: 'destructive',
      deleteVisionMeasure: 'destructive',
      addMissionMember: 'authority',
      removeMissionMember: 'authority',
      addVisionMember: 'authority',
      removeVisionMember: 'authority',
      deleteSavedView: 'destructive',
      setSecret: 'authority',
      deleteSecret: 'destructive',
      addNetworkHost: 'authority',
      removeNetworkHost: 'authority',
      blockPolicy: 'authority',
      unblockPolicy: 'authority',
      addRegistryConnection: 'authority',
      removeRegistryConnection: 'authority',
      deleteDeployBinding: 'destructive',
      setRepoToken: 'authority',
      setRunnerLogin: 'authority',
      removeRepoToken: 'authority',
      moveSecret: 'authority',
      updateTeamDeliverySettings: 'governance',
      approveProposal: 'governance',
      rejectProposal: 'governance',
      applyProposal: 'governance',
      revertProposal: 'governance',
      rescopeRunner: 'authority',
      removeRunner: 'authority',
      updateRunnerSettings: 'authority',
      addRunnerTeamGrant: 'authority',
      removeRunnerLogin: 'authority',
      removeRunnerTeamGrant: 'authority',
      attachRunnerWorkspace: 'authority',
      detachRunnerWorkspace: 'authority',
      provisionRunnerCredential: 'authority',
      deleteTaskAsset: 'destructive',
      deleteModelProfile: 'destructive',
      deleteAgentRule: 'destructive',
      deleteBudget: 'destructive',
      deleteClassifier: 'destructive',
      approveMemory: 'governance',
      rejectMemory: 'governance',
      deprecateMemory: 'destructive',
      deleteExperiment: 'destructive'
    })
  })

  test('documents the canonical lifecycle capability discovery operation', () => {
    expect(publicOperationDescriptors.find(operation => operation.name === 'getLifecycleCapabilities')).toMatchObject({
      namespacePath: ['lifecycle', 'capabilities'],
      tags: ['lifecycle'],
      readOnly: true,
      idempotent: true,
      inputSchema: { type: 'object', properties: {} },
      outputSchema: {
        properties: {
          contractVersion: { enum: ['run.v1'] },
          capabilities: { type: 'array' }
        }
      }
    })
    expect(generatedOpenApiOperationContracts.getLifecycleCapabilities).toBeDefined()
  })

  test('documents ContextPack generation mode input shape', () => {
    const descriptor = publicOperationDescriptors.find(operation => operation.name === 'createContextPack')

    expect(descriptor?.inputSchema).toMatchObject({
      properties: {
        input: {
          properties: {
            mode: {
              enum: ['planning', 'implementation', 'debugging', 'review', 'handoff']
            }
          }
        }
      }
    })
    expect(descriptor?.examples.join('\n')).toContain("mode: 'implementation'")
    expect(descriptor?.examples.join('\n')).not.toContain('focused')
  })

  test('documents workspace update and simplified Kit taxonomy operations for Code Mode', () => {
    expect(publicOperationDescriptors.find(operation => operation.name === 'updateWorkspace')).toMatchObject({
      namespacePath: ['workspaces', 'update'],
      sdk: {
        method: 'updateWorkspace',
        parameters: [
          { name: 'workspaceId', required: true },
          { name: 'input', required: true }
        ]
      }
    })
  })

  test('does not expose legacy work-model compatibility operations', () => {
    const descriptorText = publicOperationDescriptors
      .flatMap(operation => [
        operation.name,
        operation.namespacePath.join('.'),
        operation.sdk.method,
        ...operation.tags
      ])
      .join('\n')
      .toLowerCase()

    const forbidden = ['work' + 'item', 'work_' + 'item', 'work-' + 'item']

    for (const name of forbidden) expect(descriptorText).not.toContain(name)
  })

  test('documents runner StepAttempt lifecycle operations for Code Mode', () => {
    expect(publicOperationDescriptors.find(operation => operation.name === 'getRunnerFlightDeck')).toMatchObject({
      namespacePath: ['runners', 'flightDeck'],
      sdk: {
        method: 'getRunnerFlightDeck',
        parameters: [
          { name: 'workspaceId', required: true },
          { name: 'input', required: false }
        ]
      }
    })
  })

  test('documents scoped runner management and safe foreground Run operations', () => {
    expect(publicOperationDescriptors.find(operation => operation.name === 'listForegroundRunners')).toMatchObject({
      namespacePath: ['runners', 'listForeground'],
      readOnly: true,
      idempotent: true,
      sdk: { method: 'listForegroundRunners' }
    })
    expect(publicOperationDescriptors.find(operation => operation.name === 'rescopeRunner')).toMatchObject({
      namespacePath: ['runners', 'rescope'],
      approvalPolicy: { mode: 'pause', category: 'authority' },
      sdk: { method: 'rescopeRunner' }
    })
    expect(publicOperationDescriptors.find(operation => operation.name === 'addRunnerTeamGrant')).toMatchObject({
      namespacePath: ['runners', 'addTeamGrant'],
      approvalPolicy: { mode: 'pause', category: 'authority' }
    })
  })
})

function resolveRef(schema: RuntimeType.JsonValue | undefined, definitions: RuntimeType.JsonValue | undefined) {
  if (!RuntimeType.isJsonObject(schema) || !RuntimeType.isString(schema.$ref)) return schema

  return RuntimeType.isJsonObject(definitions) ? definitions[schema.$ref.replace('#/$defs/', '')] : undefined
}
