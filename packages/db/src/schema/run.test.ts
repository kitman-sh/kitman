import { getTableName, SQL } from 'drizzle-orm'
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core'
import { describe, expect, test } from 'vitest'
import { runnerReplicas, runners, stepAttempts } from './kitman'
import { controlCommands, runEvents, runMessageObservations, runMessages, runVerifications, workUnits } from './run'

function index(table: Parameters<typeof getTableConfig>[0], name: string) {
  return getTableConfig(table).indexes.find(item => item.config.name === name)?.config
}

describe('operational run storage', () => {
  test('stores bounded immutable communication records with append-only observations', () => {
    expect(getTableName(runMessages)).toBe('run_messages')
    expect(getTableName(runEvents)).toBe('run_events')
    expect(getTableName(controlCommands)).toBe('control_commands')
    expect(getTableName(runMessageObservations)).toBe('run_message_observations')
    expect(index(runMessages, 'run_messages_stream_sequence_uidx')?.unique).toBe(true)
    expect(index(runEvents, 'run_events_stream_sequence_uidx')?.unique).toBe(true)
  })
})

describe('leased work storage', () => {
  test('indexes nothing a lease or Runner heartbeat writes, so the heartbeat updates its row in place', () => {
    const dialect = new PgDialect()

    for (const table of [workUnits, stepAttempts, runVerifications, runners, runnerReplicas])
      for (const { config } of getTableConfig(table).indexes) {
        const indexed = [
          config.name,
          ...config.columns.map(column =>
            column instanceof SQL ? dialect.sqlToQuery(column).sql : 'name' in column ? column.name : ''
          ),
          config.where === undefined ? '' : dialect.sqlToQuery(config.where).sql
        ].join(' ')

        expect(indexed).not.toMatch(/lease_expires_at|last_heartbeat_at|updated_at/)
      }
  })
})
