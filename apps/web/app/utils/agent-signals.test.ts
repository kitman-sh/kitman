import { AttemptSignalNames, RunOrTaskSignalNames, StepSignalNames, type SignalQueryResult } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import {
  agentSignalsPath,
  buildSignalChartSeries,
  chartableSignalNames,
  formatSignalValue,
  isSignalQueryResult,
  runOrTaskSignalNames,
  signalGroupLabel
} from './agent-signals'

describe('agent signal catalog and query path', () => {
  test('includes every attempt and step signal once and keeps run/task signals separate', () => {
    const expected = new Set([...AttemptSignalNames, ...StepSignalNames])

    expect(new Set(chartableSignalNames)).toEqual(expected)
    expect(chartableSignalNames.length).toBe(expected.size)
    expect(runOrTaskSignalNames).toEqual([...RunOrTaskSignalNames])

    for (const signal of runOrTaskSignalNames) expect(chartableSignalNames).not.toContain(signal)
  })

  test('builds the signals.query path scoped to workspace, team, agent, period, and grouping', () => {
    expect(
      agentSignalsPath({
        workspaceId: 'ws/1',
        teamId: 'team-1',
        agent: 'reviewer',
        since: '2026-12-01T00:00:00.000Z',
        until: '2026-12-07T00:00:00.000Z',
        signals: ['latency.ms', 'tokens.input'],
        by: 'profile'
      })
    ).toBe(
      '/workspaces/ws%2F1/signals?signal=latency.ms%2Ctokens.input&agent=reviewer&since=2026-12-01T00%3A00%3A00.000Z&by=profile&teamId=team-1&until=2026-12-07T00%3A00%3A00.000Z'
    )
  })
})

describe('formatSignalValue and signalGroupLabel', () => {
  test('formats latency, tokens, counts, and missing values', () => {
    expect(formatSignalValue('latency.ms', 850)).toBe('850ms')
    expect(formatSignalValue('latency.ms', 2400)).toBe('2.4s')
    expect(formatSignalValue('tokens.input', 12450.4)).toBe('12,450')
    expect(formatSignalValue('attempts.to_serve', 1.5)).toBe('1.5')
    expect(formatSignalValue('holds.hit', 0)).toBe('0')
    expect(formatSignalValue('latency.ms', undefined)).toBe('unknown')
  })

  test('labels missing grouping keys as unknown', () => {
    expect(signalGroupLabel({ key: { model: 'sonnet-4' }, signal: 'latency.ms', count: 1, unknown: 0 }, 'model')).toBe(
      'sonnet-4'
    )
    expect(signalGroupLabel({ key: {}, signal: 'latency.ms', count: 0, unknown: 2 }, 'profile')).toBe('unknown')
    expect(signalGroupLabel({ key: { harness: '' }, signal: 'latency.ms', count: 0, unknown: 1 }, 'harness')).toBe(
      'unknown'
    )
  })
})

describe('buildSignalChartSeries', () => {
  test('builds scaled median and p90 ratios, preserves unknown-only groups, and ignores other signals', () => {
    const result: SignalQueryResult = {
      since: '2026-12-01T00:00:00.000Z',
      signals: ['latency.ms', 'finding.fate'],
      by: ['model'],
      groups: [
        {
          key: { model: 'sonnet-4' },
          signal: 'latency.ms',
          count: 5,
          median: 1000,
          p90: 2500,
          unknown: 1
        },
        {
          key: { model: 'gpt-5' },
          signal: 'latency.ms',
          count: 0,
          unknown: 3
        },
        {
          key: { model: 'sonnet-4' },
          signal: 'finding.fate',
          count: 4,
          unknown: 2,
          counts: { rejected: 1, fixed: 3 }
        }
      ]
    }

    const latency = buildSignalChartSeries(result, 'latency.ms', 'model')

    expect(latency.totalCount).toBe(5)
    expect(latency.totalUnknown).toBe(4)
    expect(latency.maxValue).toBe(2500)
    expect(latency.hasNumericStats).toBe(true)
    expect(latency.rows[0]).toMatchObject({
      label: 'sonnet-4',
      medianLabel: '1.0s',
      p90Label: '2.5s',
      medianRatio: 0.4,
      p90Ratio: 1,
      unknown: 1
    })
    expect(latency.rows[1]).toMatchObject({
      label: 'gpt-5',
      medianLabel: 'unknown',
      p90Label: 'unknown',
      hasNumericStats: false,
      unknown: 3
    })
    expect(latency.ariaLabel).toContain('sonnet-4: median 1.0s, p90 2.5s, 1 unknown')
    expect(latency.ariaLabel).toContain('gpt-5: no reported values, 3 unknown')

    const fates = buildSignalChartSeries(result, 'finding.fate', 'model')

    expect(fates.hasNumericStats).toBe(false)
    expect(fates.hasCounts).toBe(true)
    expect(fates.totalUnknown).toBe(2)
    expect(fates.rows[0]?.counts).toEqual([
      { label: 'fixed', count: 3, ratio: 0.75 },
      { label: 'rejected', count: 1, ratio: 0.25 }
    ])
  })

  test('handles zero-valued numeric stats without NaN and validates query shape', () => {
    const result: SignalQueryResult = {
      since: '2026-12-01T00:00:00.000Z',
      signals: ['holds.hit'],
      by: ['harness'],
      groups: [{ key: { harness: 'claude' }, signal: 'holds.hit', count: 2, median: 0, p90: 0, unknown: 0 }]
    }

    const series = buildSignalChartSeries(result, 'holds.hit', 'harness')

    expect(series.rows[0]?.medianRatio).toBe(0)
    expect(series.rows[0]?.p90Ratio).toBe(0)
    expect(series.rows[0]?.medianLabel).toBe('0')
    expect(isSignalQueryResult(result)).toBe(true)
    expect(isSignalQueryResult({ items: [] })).toBe(false)
    expect(isSignalQueryResult(undefined)).toBe(false)
  })
})
