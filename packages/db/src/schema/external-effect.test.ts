import { getTableName, is, type SQL } from 'drizzle-orm'
import { IndexedColumn, getTableConfig } from 'drizzle-orm/pg-core'
import { describe, expect, test } from 'vitest'
import { effectIntents, effectObservations, effectReservations, externalEffects } from './kitman'

function indexConfig(table: Parameters<typeof getTableConfig>[0], name: string) {
  return getTableConfig(table).indexes.find(index => index.config.name === name)?.config
}

function indexColumnNames(config: { columns: readonly Partial<SQL | IndexedColumn>[] } | undefined) {
  return config?.columns.map(column => (is(column, IndexedColumn) ? column.name : undefined)) ?? []
}

function checkConfig(table: Parameters<typeof getTableConfig>[0], name: string) {
  return getTableConfig(table).checks.find(check => check.name === name)
}

function foreignKeyNames(table: Parameters<typeof getTableConfig>[0]) {
  return getTableConfig(table).foreignKeys.map(foreignKey => foreignKey.getName())
}

describe('ExternalEffect relational schema', () => {
  test('exports the four canonical records', () => {
    expect(getTableName(externalEffects)).toBe('external_effects')
    expect(getTableName(effectIntents)).toBe('effect_intents')
    expect(getTableName(effectReservations)).toBe('effect_reservations')
    expect(getTableName(effectObservations)).toBe('effect_observations')
  })

  test('enforces stable effect and intent identities with lookup/deadline indexes', () => {
    expect(indexConfig(externalEffects, 'external_effects_workspace_effect_key_uidx')?.unique).toBe(true)
    expect(indexColumnNames(indexConfig(externalEffects, 'external_effects_workspace_effect_key_uidx'))).toEqual([
      'workspace_id',
      'effect_key_digest'
    ])
    expect(indexColumnNames(indexConfig(externalEffects, 'external_effects_state_deadline_idx'))).toEqual([
      'state',
      'execute_by',
      'reconcile_by',
      'id'
    ])
    expect(indexColumnNames(indexConfig(effectIntents, 'effect_intents_pending_idx'))).toEqual([
      'publication_status',
      'available_at',
      'execute_by',
      'id'
    ])
  })

  test('indexes active reservation expiry and append-only observations', () => {
    expect(indexColumnNames(indexConfig(effectReservations, 'effect_reservations_expiry_idx'))).toEqual([
      'phase',
      'expires_at',
      'id'
    ])
    expect(indexColumnNames(indexConfig(effectObservations, 'effect_observations_effect_created_idx'))).toEqual([
      'external_effect_id',
      'created_at',
      'id'
    ])
    expect(checkConfig(externalEffects, 'external_effects_state_check')).toBeDefined()
    expect(checkConfig(effectIntents, 'effect_intents_publication_status_check')).toBeDefined()
    expect(checkConfig(effectReservations, 'effect_reservations_phase_check')).toBeDefined()
    expect(checkConfig(effectObservations, 'effect_observations_target_check')).toBeDefined()
    expect(checkConfig(externalEffects, 'external_effects_deadline_order_check')).toBeDefined()
    expect(checkConfig(effectIntents, 'effect_intents_deadline_order_check')).toBeDefined()
    expect(foreignKeyNames(externalEffects)).toContain('external_effects_team_workspace_fkey')
    expect(foreignKeyNames(effectIntents)).toContain('effect_intents_team_workspace_fkey')
    expect(foreignKeyNames(effectIntents)).toContain('effect_intents_external_effect_workspace_fkey')
    expect(foreignKeyNames(effectReservations)).toContain('effect_reservations_external_effect_workspace_fkey')
    expect(foreignKeyNames(effectReservations)).toContain('effect_reservations_effect_intent_workspace_fkey')
    expect(foreignKeyNames(effectObservations)).toContain('effect_observations_external_effect_workspace_fkey')
    expect(foreignKeyNames(effectObservations)).toContain('effect_observations_effect_intent_workspace_fkey')
    expect(foreignKeyNames(effectObservations)).toContain('effect_observations_reservation_workspace_fkey')
  })
})
