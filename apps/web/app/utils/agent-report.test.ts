import type { AgentReport } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import {
  agentReportPath,
  agentReportRows,
  formatAgentReportAttemptsToServe,
  formatAgentReportCounts,
  formatAgentReportDuration,
  formatAgentReportFallback,
  formatAgentReportLatency,
  formatAgentReportTokens,
  parsePeriodTimestamp,
  validateAgentReportPeriod
} from './agent-report'

describe('agentReport period parsing and validation', () => {
  test('treats empty inputs as unpicked with no error', () => {
    expect(validateAgentReportPeriod('', '')).toEqual({ since: undefined, until: undefined, error: undefined })
    expect(validateAgentReportPeriod('   ', '2026-12-10')).toEqual({
      since: undefined,
      until: undefined,
      error: undefined
    })
  })

  test('parses date-only inputs to UTC day bounds and ISO timestamps as-is', () => {
    expect(parsePeriodTimestamp('2026-12-01', 'since')).toBe('2026-12-01T00:00:00.000Z')
    expect(parsePeriodTimestamp('2026-12-02', 'until')).toBe('2026-12-02T23:59:59.999Z')
    expect(parsePeriodTimestamp('2024-02-29', 'since')).toBe('2024-02-29T00:00:00.000Z')
    expect(parsePeriodTimestamp('2026-12-01T09:30:00.000Z', 'since')).toBe('2026-12-01T09:30:00.000Z')
  })

  test('rejects impossible date-only calendar dates', () => {
    expect(parsePeriodTimestamp('2026-02-31', 'since')).toBeUndefined()
    expect(parsePeriodTimestamp('2026-02-29', 'until')).toBeUndefined()
    expect(parsePeriodTimestamp('2026-04-31', 'since')).toBeUndefined()
    expect(validateAgentReportPeriod('2026-02-31', '')).toEqual({
      since: undefined,
      until: undefined,
      error: 'Start time must be a valid date and time.'
    })
  })

  test('rejects invalid timestamps and until earlier than since', () => {
    expect(validateAgentReportPeriod('not-a-date', '')).toEqual({
      since: undefined,
      until: undefined,
      error: 'Start time must be a valid date and time.'
    })
    expect(validateAgentReportPeriod('2026-12-10T00:00:00.000Z', 'bad')).toEqual({
      since: undefined,
      until: undefined,
      error: 'End time must be a valid date and time.'
    })
    expect(validateAgentReportPeriod('2026-12-10T12:00:00.000Z', '2026-12-10T11:59:00.000Z')).toEqual({
      since: undefined,
      until: undefined,
      error: 'End time must be at or after start time.'
    })
  })

  test('accepts equal or later until values and optional until', () => {
    expect(validateAgentReportPeriod('2026-12-10T12:00:00.000Z', '')).toEqual({
      since: '2026-12-10T12:00:00.000Z',
      until: undefined,
      error: undefined
    })
    expect(validateAgentReportPeriod('2026-12-10T12:00:00.000Z', '2026-12-10T12:00:00.000Z')).toEqual({
      since: '2026-12-10T12:00:00.000Z',
      until: '2026-12-10T12:00:00.000Z',
      error: undefined
    })
  })
})

describe('agentReportPath', () => {
  test('builds the family query grouped by harness, model, and effort', () => {
    expect(
      agentReportPath({
        workspaceId: 'ws/1',
        teamId: 'team-1',
        agent: 'reviewer',
        since: '2026-12-01T00:00:00.000Z',
        until: '2026-12-07T00:00:00.000Z'
      })
    ).toBe(
      '/workspaces/ws%2F1/agents/report?agent=reviewer&since=2026-12-01T00%3A00%3A00.000Z&by=harness%2Cmodel%2Ceffort&teamId=team-1&until=2026-12-07T00%3A00%3A00.000Z'
    )
  })
})

describe('agentReportRows and formatting', () => {
  test('joins attempt and step groups, fills missing dimensions with unknown, and preserves unmatched rows', () => {
    const report: AgentReport = {
      since: '2026-12-01T00:00:00.000Z',
      by: ['harness', 'model', 'effort'],
      groups: [
        {
          key: { harness: 'claude', model: 'sonnet-4' },
          attempts: 4,
          served: 3,
          failed: 1,
          failedByReason: { rate_limited: 1 },
          tokens: { input: 1200, output: 300, cached: 400, reported: 3, unknown: 1 },
          latency: { medianMs: 850, p90Ms: 2400, reported: 3, unknown: 1 },
          reportedModels: ['claude-sonnet-4-20260101'],
          findingFates: { fixed: 2, rejected: 1 }
        }
      ],
      steps: [
        {
          key: { harness: 'claude', model: 'sonnet-4', effort: 'unknown' },
          steps: 3,
          servedSteps: 3,
          fallenBackSteps: 1,
          fallbackUnknownSteps: 0,
          fallbackRate: 1 / 3,
          attemptsToServe: { median: 1, p90: 2, mean: 4 / 3, reported: 3 },
          skipsByReason: { missing_harness: 1 }
        },
        {
          key: { harness: 'codex' },
          steps: 2,
          servedSteps: 1,
          fallenBackSteps: 0,
          fallbackUnknownSteps: 1,
          attemptsToServe: { reported: 0 },
          skipsByReason: {}
        }
      ]
    }

    const rows = agentReportRows(report)

    expect(rows.map(row => [row.harness, row.model, row.effort, Boolean(row.attempt), Boolean(row.step)])).toEqual([
      ['claude', 'sonnet-4', 'unknown', true, true],
      ['codex', 'unknown', 'unknown', false, true]
    ])
    expect(formatAgentReportTokens(rows[0]?.attempt?.tokens)).toBe('in 1,200 · out 300 · cached 400')
    expect(formatAgentReportTokens({ reported: 0, unknown: 2 })).toBe('unknown')
    expect(formatAgentReportDuration(850)).toBe('850ms')
    expect(formatAgentReportDuration(2400)).toBe('2.4s')
    expect(formatAgentReportLatency(rows[0]?.attempt?.latency)).toBe('p50 850ms · p90 2.4s')
    expect(formatAgentReportLatency({ reported: 0, unknown: 1 })).toBe('unknown')
    expect(formatAgentReportFallback(rows[0]?.step)).toBe('33% (1/3)')
    expect(formatAgentReportFallback(rows[1]?.step)).toBe('unknown')
    expect(formatAgentReportAttemptsToServe(rows[0]?.step?.attemptsToServe)).toBe('p50 1 · p90 2')
    expect(formatAgentReportAttemptsToServe(rows[1]?.step?.attemptsToServe)).toBe('unknown')
    expect(formatAgentReportCounts(rows[0]?.attempt?.findingFates)).toEqual(['fixed: 2', 'rejected: 1'])
  })
})
