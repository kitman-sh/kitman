import { getTableName, is } from 'drizzle-orm'
import { IndexedColumn, getTableConfig } from 'drizzle-orm/pg-core'
import { describe, expect, test } from 'vitest'
import {
  deliveryAttemptEffects,
  deliveryAttemptObservations,
  deliveryAttempts,
  deliveryPolicies,
  epicDeliveryFacts,
  epicDeliveryWriterLeases
} from './delivery'
import { changeRequestObservations, changeRequests, changeRequestTasks } from './kitman'

function index(table: Parameters<typeof getTableConfig>[0], name: string) {
  return getTableConfig(table).indexes.find(item => item.config.name === name)?.config
}

function check(table: Parameters<typeof getTableConfig>[0], name: string) {
  return getTableConfig(table).checks.find(item => item.name === name)
}

describe('provider-neutral delivery schema', () => {
  test('exports immutable policy, attempt, ChangeRequest, and effect link records', () => {
    expect(getTableName(deliveryPolicies)).toBe('delivery_policies')
    expect(getTableName(deliveryAttempts)).toBe('delivery_attempts')
    expect(getTableName(deliveryAttemptEffects)).toBe('delivery_attempt_effects')
    expect(getTableName(deliveryAttemptObservations)).toBe('delivery_attempt_observations')
    expect(getTableName(epicDeliveryWriterLeases)).toBe('epic_delivery_writer_leases')
    expect(getTableName(epicDeliveryFacts)).toBe('epic_delivery_facts')
  })

  test('pins policy versions, attempts, and provider identities uniquely', () => {
    expect(index(deliveryPolicies, 'delivery_policies_workspace_repo_epic_version_uidx')?.unique).toBe(true)
    expect(index(deliveryAttempts, 'delivery_attempts_workspace_delivery_number_uidx')?.unique).toBe(true)
    expect(index(deliveryAttempts, 'delivery_attempts_id_team_uidx')?.unique).toBe(true)
    expect(check(deliveryPolicies, 'delivery_policies_digest_check')).toBeDefined()
    expect(check(deliveryAttempts, 'delivery_attempts_sha_check')).toBeDefined()
    expect(getTableConfig(deliveryAttempts).columns.find(column => column.name === 'author_lineage_json')).toBeDefined()
    expect(index(epicDeliveryFacts, 'epic_delivery_facts_workspace_fact_key_uidx')?.unique).toBe(true)
    expect(check(epicDeliveryFacts, 'epic_delivery_facts_kind_check')).toBeDefined()
    expect(check(epicDeliveryFacts, 'epic_delivery_facts_sha_check')).toBeDefined()
  })

  test('links delivery attempts to the canonical provider ChangeRequest identity', () => {
    const canonicalColumns = getTableConfig(changeRequests).columns.map(column => column.name)
    const attemptColumns = getTableConfig(deliveryAttempts).columns.map(column => column.name)

    expect(canonicalColumns).toContain('provider_repository_id')
    expect(attemptColumns).toContain('change_request_id')
    expect(index(changeRequests, 'change_requests_provider_external_uidx')?.unique).toBe(true)
    expect(getTableName(changeRequestObservations)).toBe('change_request_observations')
    expect(index(changeRequestObservations, 'change_request_observations_request_observed_idx')).toBeUndefined()
    const baseShaIndex = index(changeRequestObservations, 'change_request_observations_request_base_sha_idx')
    expect(baseShaIndex).toBeDefined()
    expect(baseShaIndex?.columns.map(column => (is(column, IndexedColumn) ? column.name : undefined))).toEqual([
      'change_request_id',
      'observed_at'
    ])
    expect(baseShaIndex?.where).toBeDefined()
    const observedAtCol = baseShaIndex?.columns[1]
    expect(is(observedAtCol, IndexedColumn) ? observedAtCol.indexConfig : undefined).toMatchObject({
      order: 'desc',
      nulls: 'first'
    })
    expect(check(changeRequestObservations, 'change_request_observations_status_check')).toBeDefined()
    expect(check(changeRequestObservations, 'change_request_observations_sha_check')).toBeDefined()
    expect(check(changeRequestObservations, 'change_request_observations_digest_check')).toBeDefined()
    expect(canonicalColumns).not.toContain('task_id')
    expect(getTableConfig(changeRequestTasks).primaryKeys[0]?.columns.map(column => column.name)).toEqual([
      'change_request_id',
      'task_id'
    ])
  })

  test('keeps the integration writer lease fenced and expiry-indexed', () => {
    expect(
      index(epicDeliveryWriterLeases, 'epic_delivery_writer_leases_expiry_idx')?.columns.map(column =>
        is(column, IndexedColumn) ? column.name : undefined
      )
    ).toEqual(['status', 'expires_at'])
    expect(check(epicDeliveryWriterLeases, 'epic_delivery_writer_leases_status_check')).toBeDefined()
    expect(check(epicDeliveryWriterLeases, 'epic_delivery_writer_leases_sha_check')).toBeDefined()
    expect(check(epicDeliveryWriterLeases, 'epic_delivery_writer_leases_policy_digest_check')).toBeDefined()
  })

  test('indexes reconciliation and effect lookup independently', () => {
    expect(
      index(deliveryAttempts, 'delivery_attempts_status_reconciliation_idx')?.columns.map(column =>
        is(column, IndexedColumn) ? column.name : undefined
      )
    ).toEqual(['status', 'reconciliation_state', 'created_at', 'id'])
    expect(
      index(deliveryAttemptEffects, 'delivery_attempt_effects_effect_idx')?.columns.map(column =>
        is(column, IndexedColumn) ? column.name : undefined
      )
    ).toEqual(['external_effect_id', 'created_at', 'id'])
  })
})
