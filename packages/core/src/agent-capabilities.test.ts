import type * as Schema from 'effect/Schema'
import { guard, jsonSchema } from './schema'
import * as RuntimeType from './runtime-type'
import type { JsonValue } from './runtime-type'
import { describe, expect, test } from 'vitest'
import { KitmanAgentCapabilities, KitmanAgentCapabilityNames } from './agent-capabilities'

function capability(name: string) {
  const found = KitmanAgentCapabilities.find(item => item.name === name)

  if (!found) throw new Error(`Missing capability: ${name}`)

  return found
}

type SchemaProperties = {
  readonly [property: string]: JsonValue
}

function schemaProperties(schema: Schema.Top) {
  // SAFETY: every capability input and output is a Struct, whose JSON Schema is an object schema.
  return jsonSchema(schema).properties as SchemaProperties
}

function requiredFields(schema: Schema.Top) {
  // SAFETY: as above.
  return (jsonSchema(schema).required ?? []) as readonly string[]
}

describe('Kitman Agent capability contracts', () => {
  test('defines the exact approved tool surface', () => {
    expect(KitmanAgentCapabilityNames).toEqual([
      'kitman_resolve_team_context',
      'kitman_list_accessible_teams',
      'kitman_get_task',
      'kitman_search_tasks',
      'kitman_list_task_dependencies',
      'kitman_list_repo_bindings',
      'kitman_create_repo_binding',
      'kitman_list_task_members',
      'kitman_add_task_member',
      'kitman_remove_task_member',
      'kitman_list_task_thread_entries',
      'kitman_list_task_sessions',
      'kitman_get_session',
      'kitman_list_session_updates',
      'kitman_get_context_pack_snapshot',
      'kitman_get_latest_context_pack',
      'kitman_get_context_pack_retrieval_ref',
      'kitman_record_context_relevance_feedback',
      'kitman_get_task_execution_record',
      'kitman_list_memories',
      'kitman_get_memory',
      'kitman_get_context_pack',
      'kitman_record_session_update',
      'kitman_record_task_thread_entry',
      'kitman_post_task_question',
      'kitman_record_decision',
      'kitman_record_blocker',
      'kitman_link_task_artifact',
      'kitman_create_task_asset_upload',
      'kitman_complete_task_asset_upload',
      'kitman_get_task_asset_download_url',
      'kitman_delete_task_asset',
      'kitman_propose_memory',
      'kitman_generate_handoff'
    ])
    expect(KitmanAgentCapabilities.map(item => item.name)).toEqual(KitmanAgentCapabilityNames)
  })

  test('uses strict shared contracts for context and session tools', () => {
    const contextInput = schemaProperties(capability('kitman_get_context_pack').input)
    const sessionInput = schemaProperties(capability('kitman_record_session_update').input)
    const decisionInput = schemaProperties(capability('kitman_record_decision').input)
    const blockerInput = schemaProperties(capability('kitman_record_blocker').input)
    const handoffInput = schemaProperties(capability('kitman_generate_handoff').input)

    expect(requiredFields(capability('kitman_get_context_pack').input)).toEqual(['taskId'])
    expect(contextInput.mode).toEqual(expect.objectContaining({ enum: expect.any(Array) }))
    expect(requiredFields(capability('kitman_record_session_update').input)).toEqual(['taskId', 'kind', 'content'])
    expect(sessionInput.kind).toEqual(expect.objectContaining({ enum: expect.any(Array) }))
    expect(sessionInput.content).toEqual(expect.objectContaining({ minLength: 1 }))
    expect(requiredFields(capability('kitman_record_decision').input)).toEqual(['taskId', 'content'])
    expect(decisionInput.content).toEqual(expect.objectContaining({ minLength: 1 }))
    expect(requiredFields(capability('kitman_record_blocker').input)).toEqual(['taskId', 'content'])
    expect(blockerInput.content).toEqual(expect.objectContaining({ minLength: 1 }))
    expect(requiredFields(capability('kitman_generate_handoff').input)).toEqual(['taskId', 'summary'])
    expect(handoffInput.nextSteps).toBeDefined()
    expect(handoffInput.openQuestions).toBeDefined()
  })

  test('uses strict shared contracts for search, memory, and status tools', () => {
    const searchInput = schemaProperties(capability('kitman_search_tasks').input)
    const searchOutput = schemaProperties(capability('kitman_search_tasks').output)
    const memoryInput = schemaProperties(capability('kitman_propose_memory').input)
    // SAFETY: integer schemas carry these JSON Schema keywords.
    const limit = searchInput.limit as { minimum?: number; maximum?: number }

    expect(limit.minimum).toBe(1)
    expect(limit.maximum).toBe(50)
    expect(searchInput.status).toEqual(expect.objectContaining({ minLength: 1, maxLength: 120 }))
    expect(searchOutput.items).toBeDefined()
    expect(searchOutput.resolvedScope).toBeDefined()
    expect(requiredFields(capability('kitman_propose_memory').input)).toEqual(['scopeType', 'scopeId', 'content'])
    expect(memoryInput.scopeType).toEqual(expect.objectContaining({ enum: expect.any(Array) }))
    expect(memoryInput.confidence).toEqual(expect.objectContaining({ enum: expect.any(Array) }))
    expect(memoryInput.content).toEqual(expect.objectContaining({ minLength: 1 }))
    expect(memoryInput.kind).toEqual(expect.objectContaining({ enum: ['rule', 'taste'] }))
    expect(schemaProperties(capability('kitman_list_memories').input).kind).toEqual(
      expect.objectContaining({ enum: ['rule', 'taste'] })
    )
  })

  test('uses narrow non-secret contracts for RepoBinding tools', () => {
    const listInput = schemaProperties(capability('kitman_list_repo_bindings').input)
    const createInput = schemaProperties(capability('kitman_create_repo_binding').input)
    const createOutput = schemaProperties(capability('kitman_create_repo_binding').output)

    expect(requiredFields(capability('kitman_list_repo_bindings').input)).toEqual([])
    expect(listInput.teamId).toBeDefined()
    expect(schemaProperties(capability('kitman_list_repo_bindings').output)).toEqual(
      expect.objectContaining({ items: expect.any(Object) })
    )
    expect(requiredFields(capability('kitman_create_repo_binding').input)).toEqual([
      'provider',
      'host',
      'owner',
      'name',
      'defaultTargetBranch'
    ])
    expect(createInput.provider).toEqual(expect.objectContaining({ enum: expect.any(Array) }))
    expect(createInput.pathPrefix).toBeDefined()
    expect(createInput.credentialRefs).toBeDefined()
    expect(createInput.token).toBeUndefined()
    expect(createInput.privateKey).toBeUndefined()
    expect(createInput.rawSource).toBeUndefined()
    expect(createOutput.repoBinding).toBeDefined()

    const createValidator = guard(capability('kitman_create_repo_binding').input)
    expect(
      createValidator({
        teamId: 'team-1',
        provider: 'github',
        host: 'github.com',
        owner: 'acme',
        name: 'acme',
        defaultTargetBranch: 'main',
        pathPrefix: 'packages/platform'
      })
    ).toBe(true)

    for (const pathPrefix of [
      '/packages/platform',
      '../platform',
      'packages/../platform',
      'packages\\platform',
      ' packages/platform',
      'packages/platform '
    ]) {
      expect(
        createValidator({
          teamId: 'team-1',
          provider: 'github',
          host: 'github.com',
          owner: 'acme',
          name: 'acme',
          defaultTargetBranch: 'main',
          pathPrefix
        })
      ).toBe(false)
    }
  })

  test('uses narrow shared contracts for dependency, eligibility, and queue tools', () => {
    const dependencyInput = schemaProperties(capability('kitman_list_task_dependencies').input)

    expect(requiredFields(capability('kitman_list_task_dependencies').input)).toEqual(['taskId'])
    expect(dependencyInput.taskId).toBeDefined()
    expect(schemaProperties(capability('kitman_list_task_dependencies').output)).toEqual(
      expect.objectContaining({ items: expect.any(Object) })
    )
  })

  test('uses narrow shared contracts for Task collaboration tools', () => {
    const threadListInput = schemaProperties(capability('kitman_list_task_thread_entries').input)
    const threadInput = schemaProperties(capability('kitman_record_task_thread_entry').input)
    const questionInput = schemaProperties(capability('kitman_post_task_question').input)
    const linkInput = schemaProperties(capability('kitman_link_task_artifact').input)

    expect(requiredFields(capability('kitman_list_task_thread_entries').input)).toEqual(['taskId'])
    expect(threadListInput.limit).toEqual(expect.objectContaining({ minimum: 1, maximum: 100 }))
    expect(schemaProperties(capability('kitman_list_task_thread_entries').output)).toEqual(
      expect.objectContaining({ items: expect.any(Object) })
    )
    expect(requiredFields(capability('kitman_record_task_thread_entry').input)).toEqual(['taskId', 'kind', 'content'])
    expect(threadInput.kind).toEqual(expect.objectContaining({ enum: expect.any(Array) }))
    expect(threadInput.content).toEqual(expect.objectContaining({ minLength: 1 }))
    expect(requiredFields(capability('kitman_post_task_question').input)).toEqual(['taskId', 'content'])
    expect(questionInput.content).toEqual(expect.objectContaining({ minLength: 1 }))
    expect(requiredFields(capability('kitman_link_task_artifact').input)).toEqual(['taskId', 'kind', 'url'])
    expect(linkInput.url).toEqual(expect.objectContaining({ minLength: 1 }))
  })

  test('uses narrow shared contracts for Task workflow mutation tools', () => {
    expect(requiredFields(capability('kitman_list_accessible_teams').input)).toEqual([])
    expect(schemaProperties(capability('kitman_list_accessible_teams').output)).toEqual(
      expect.objectContaining({ items: expect.any(Object) })
    )
    expect(requiredFields(capability('kitman_resolve_team_context').input)).toEqual([])
    expect(schemaProperties(capability('kitman_resolve_team_context').input)).toEqual(
      expect.objectContaining({ workspaceId: expect.any(Object), repoIdentity: expect.any(Object) })
    )
    expect(schemaProperties(capability('kitman_resolve_team_context').output)).toEqual(
      expect.objectContaining({ candidates: expect.any(Object), warnings: expect.any(Object) })
    )
    expect(requiredFields(capability('kitman_list_task_members').input)).toEqual(['taskId'])
    expect(schemaProperties(capability('kitman_list_task_members').output)).toEqual(
      expect.objectContaining({ items: expect.any(Object) })
    )
    expect(requiredFields(capability('kitman_add_task_member').input)).toEqual(['taskId', 'member'])
    expect(requiredFields(capability('kitman_remove_task_member').input)).toEqual(['taskId', 'memberId'])
  })

  test('uses read-only resource contracts for ContextPacks, Sessions, StepAttempts, and Memory', () => {
    const latestContextInput = schemaProperties(capability('kitman_get_latest_context_pack').input)
    const retrievalInput = schemaProperties(capability('kitman_get_context_pack_retrieval_ref').input)
    const memoryListInput = schemaProperties(capability('kitman_list_memories').input)

    expect(requiredFields(capability('kitman_list_task_sessions').input)).toEqual(['taskId'])
    expect(schemaProperties(capability('kitman_list_task_sessions').output)).toEqual(
      expect.objectContaining({ items: expect.any(Object) })
    )
    expect(requiredFields(capability('kitman_get_session').input)).toEqual(['sessionId'])
    expect(schemaProperties(capability('kitman_get_session').output)).toEqual(
      expect.objectContaining({ session: expect.any(Object) })
    )
    expect(requiredFields(capability('kitman_list_session_updates').input)).toEqual(['sessionId'])
    expect(schemaProperties(capability('kitman_list_session_updates').output)).toEqual(
      expect.objectContaining({ items: expect.any(Object) })
    )

    expect(requiredFields(capability('kitman_get_context_pack_snapshot').input)).toEqual(['contextPackId'])
    expect(requiredFields(capability('kitman_get_latest_context_pack').input)).toEqual(['taskId'])
    expect(latestContextInput.mode).toEqual(expect.objectContaining({ enum: expect.any(Array) }))
    expect(schemaProperties(capability('kitman_get_latest_context_pack').output)).toEqual(
      expect.objectContaining({ contextPackId: expect.any(Object), contentMarkdown: expect.any(Object) })
    )
    expect(requiredFields(capability('kitman_get_context_pack_retrieval_ref').input)).toEqual(['contextPackId', 'ref'])
    expect(retrievalInput.ref).toEqual(expect.objectContaining({ properties: expect.any(Object) }))
    expect(schemaProperties(capability('kitman_get_context_pack_retrieval_ref').output)).toEqual(
      expect.objectContaining({
        contextPackId: expect.any(Object),
        ref: expect.any(Object),
        contentMarkdown: expect.any(Object),
        safety: expect.any(Object)
      })
    )
    expect(requiredFields(capability('kitman_record_context_relevance_feedback').input)).toEqual([
      'kind',
      'contextPackId',
      'content'
    ])
    expect(schemaProperties(capability('kitman_record_context_relevance_feedback').output)).toEqual(
      expect.objectContaining({ feedback: expect.any(Object), proposal: expect.any(Object) })
    )

    expect(requiredFields(capability('kitman_get_task_execution_record').input)).toEqual(['taskId'])
    expect(schemaProperties(capability('kitman_get_task_execution_record').output)).toEqual(
      expect.objectContaining({ taskId: expect.any(Object), items: expect.any(Object), pageInfo: expect.any(Object) })
    )

    expect(requiredFields(capability('kitman_list_memories').input)).toEqual([])
    expect(memoryListInput.status).toEqual(expect.objectContaining({ enum: expect.any(Array) }))
    expect(memoryListInput.scopeType).toEqual(expect.objectContaining({ enum: expect.any(Array) }))
    expect(memoryListInput.limit).toEqual(expect.objectContaining({ minimum: 1, maximum: 100 }))
    expect(requiredFields(capability('kitman_get_memory').input)).toEqual(['memoryId'])
    expect(schemaProperties(capability('kitman_get_memory').output)).toEqual(
      expect.objectContaining({ memory: expect.any(Object) })
    )
  })

  test('uses narrow shared contracts for Task asset tools', () => {
    const createInput = schemaProperties(capability('kitman_create_task_asset_upload').input)
    const completeInput = schemaProperties(capability('kitman_complete_task_asset_upload').input)
    const downloadInput = schemaProperties(capability('kitman_get_task_asset_download_url').input)
    const deleteInput = schemaProperties(capability('kitman_delete_task_asset').input)
    const createOutput = schemaProperties(capability('kitman_create_task_asset_upload').output)
    const downloadOutput = schemaProperties(capability('kitman_get_task_asset_download_url').output)

    expect(requiredFields(capability('kitman_create_task_asset_upload').input)).toEqual([
      'taskId',
      'filename',
      'contentType',
      'byteSize',
      'checksumSha256'
    ])
    expect(createInput.checksumSha256).toEqual(expect.objectContaining({ pattern: '^[a-fA-F0-9]{64}$' }))
    expect(requiredFields(capability('kitman_complete_task_asset_upload').input)).toEqual(['assetId'])
    expect(requiredFields(capability('kitman_get_task_asset_download_url').input)).toEqual(['assetId'])
    expect(requiredFields(capability('kitman_delete_task_asset').input)).toEqual(['assetId'])
    expect(completeInput.assetId).toBeDefined()
    expect(downloadInput.assetId).toBeDefined()
    expect(deleteInput.assetId).toBeDefined()
    expect(createOutput.asset).toBeDefined()
    expect(createOutput.upload).toBeDefined()
    expect(downloadOutput.download).toBeDefined()
  })

  test('defines structured output schemas and MCP annotations', () => {
    expect(capability('kitman_get_task').annotations).toEqual(expect.objectContaining({ readOnlyHint: true }))
    expect(capability('kitman_list_task_dependencies').annotations).toEqual(
      expect.objectContaining({ readOnlyHint: true })
    )
    expect(capability('kitman_list_repo_bindings').annotations).toEqual(expect.objectContaining({ readOnlyHint: true }))
    expect(capability('kitman_list_task_thread_entries').annotations).toEqual(
      expect.objectContaining({ readOnlyHint: true })
    )
    expect(capability('kitman_get_latest_context_pack').annotations).toEqual(
      expect.objectContaining({ readOnlyHint: true })
    )
    expect(capability('kitman_get_context_pack_retrieval_ref').annotations).toEqual(
      expect.objectContaining({ readOnlyHint: true })
    )
    expect(capability('kitman_record_context_relevance_feedback').annotations).toEqual(
      expect.objectContaining({ readOnlyHint: false, destructiveHint: false })
    )
    expect(capability('kitman_get_task_execution_record').annotations).toEqual(
      expect.objectContaining({ readOnlyHint: true })
    )
    expect(capability('kitman_list_memories').annotations).toEqual(expect.objectContaining({ readOnlyHint: true }))
    expect(capability('kitman_create_repo_binding').annotations).toEqual(
      expect.objectContaining({ readOnlyHint: false, destructiveHint: false })
    )
    expect(capability('kitman_get_context_pack').annotations).toEqual(expect.objectContaining({ readOnlyHint: false }))

    expect(schemaProperties(capability('kitman_get_task').output)).toEqual(
      expect.objectContaining({ task: expect.any(Object) })
    )
    expect(schemaProperties(capability('kitman_search_tasks').output)).toEqual(
      expect.objectContaining({ items: expect.any(Object) })
    )
    expect(schemaProperties(capability('kitman_list_repo_bindings').output)).toEqual(
      expect.objectContaining({ items: expect.any(Object) })
    )
    expect(schemaProperties(capability('kitman_create_repo_binding').output)).toEqual(
      expect.objectContaining({ repoBinding: expect.any(Object) })
    )
    expect(schemaProperties(capability('kitman_get_context_pack').output)).toEqual(
      expect.objectContaining({ contextPackId: expect.any(Object), contentMarkdown: expect.any(Object) })
    )
    expect(schemaProperties(capability('kitman_record_session_update').output)).toEqual(
      expect.objectContaining({
        sessionId: expect.any(Object),
        sessionUpdateId: expect.any(Object),
        kind: expect.any(Object)
      })
    )
    expect(schemaProperties(capability('kitman_record_task_thread_entry').output)).toEqual(
      expect.objectContaining({ threadEntryId: expect.any(Object), kind: expect.any(Object) })
    )
    expect(schemaProperties(capability('kitman_post_task_question').output)).toEqual(
      expect.objectContaining({ threadEntryId: expect.any(Object), kind: expect.any(Object) })
    )
    expect(schemaProperties(capability('kitman_link_task_artifact').output)).toEqual(
      expect.objectContaining({ linkId: expect.any(Object), threadEntryId: expect.any(Object) })
    )
    expect(schemaProperties(capability('kitman_create_task_asset_upload').output)).toEqual(
      expect.objectContaining({ asset: expect.any(Object), upload: expect.any(Object) })
    )
    expect(schemaProperties(capability('kitman_complete_task_asset_upload').output)).toEqual(
      expect.objectContaining({ asset: expect.any(Object) })
    )
    expect(schemaProperties(capability('kitman_get_task_asset_download_url').output)).toEqual(
      expect.objectContaining({ download: expect.any(Object) })
    )
    expect(schemaProperties(capability('kitman_delete_task_asset').output)).toEqual(
      expect.objectContaining({ deleted: expect.any(Object) })
    )
    expect(schemaProperties(capability('kitman_propose_memory').output)).toEqual(
      expect.objectContaining({ memoryId: expect.any(Object), status: expect.any(Object) })
    )
    expect(schemaProperties(capability('kitman_generate_handoff').output)).toEqual(
      expect.objectContaining({
        sessionId: expect.any(Object),
        sessionUpdateId: expect.any(Object),
        ended: expect.any(Object),
        handoffMarkdown: expect.any(Object)
      })
    )
  })

  test('serializes capability schemas to JSON for Agent Auth registration', () => {
    const registered = KitmanAgentCapabilities.map(item => ({
      name: item.name,
      input: jsonSchema(item.input),
      output: jsonSchema(item.output)
    }))

    expect(() => JSON.stringify(registered)).not.toThrow()
    const serialized = RuntimeType.toJsonValue(JSON.parse(JSON.stringify(registered)))

    expect(serialized).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'kitman_get_context_pack',
          input: expect.any(Object),
          output: expect.any(Object)
        })
      ])
    )
  })
})
