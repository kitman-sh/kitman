import { describe, expect, it } from 'vitest'
import { lostEnvironment } from './lost-runners'
import {
  isEnvironmentLostFailureSummary,
  isRequestNetworkHostToolName,
  isStructuredEnvironmentLostEvent
} from './transcript-reads'

describe('isRequestNetworkHostToolName', () => {
  it('matches bare and harness-prefixed MCP names', () => {
    expect(isRequestNetworkHostToolName('request_network_host')).toBe(true)
    expect(isRequestNetworkHostToolName('mcp__kitman__request_network_host')).toBe(true)
    expect(isRequestNetworkHostToolName('kitman_request_network_host')).toBe(true)
  })

  it('rejects unrelated or partial names', () => {
    expect(isRequestNetworkHostToolName('myrequest_network_host')).toBe(false)
    expect(isRequestNetworkHostToolName('request_network_host_v2')).toBe(false)
    expect(isRequestNetworkHostToolName('mcp__kitman__ask')).toBe(false)
    expect(isRequestNetworkHostToolName(null)).toBe(false)
    expect(isRequestNetworkHostToolName(undefined)).toBe(false)
  })
})

describe('isStructuredEnvironmentLostEvent', () => {
  it('accepts structured error and failureReason/code signals', () => {
    expect(isStructuredEnvironmentLostEvent({ kind: 'lifecycle', failureReason: 'environment_lost' })).toBe(true)
    expect(isStructuredEnvironmentLostEvent({ kind: 'error', code: 'environment_lost' })).toBe(true)
    expect(isStructuredEnvironmentLostEvent({ kind: 'harness_error', text: 'environment_lost: guest gone' })).toBe(true)
    expect(isStructuredEnvironmentLostEvent({ type: 'error', reason: 'environment_lost: host rebooted' })).toBe(true)
  })

  it('ignores non-error transcript entries mentioning environment_lost', () => {
    expect(isStructuredEnvironmentLostEvent({ kind: 'message', text: "const err = 'environment_lost'" })).toBe(false)
    expect(
      isStructuredEnvironmentLostEvent({
        kind: 'tool_result',
        text: 'grep found environment_lost in step-environment.ts'
      })
    ).toBe(false)
    expect(isStructuredEnvironmentLostEvent({ kind: 'network_host_refused', reason: 'environment_lost' })).toBe(false)
    expect(isStructuredEnvironmentLostEvent({ kind: 'harness_error', text: 'environment_lost_helper threw' })).toBe(
      false
    )
  })
})

describe('isEnvironmentLostFailureSummary', () => {
  it('matches structured prefix and Kitman lostEnvironment message', () => {
    expect(isEnvironmentLostFailureSummary('environment_lost: VM crashed')).toBe(true)
    expect(isEnvironmentLostFailureSummary(lostEnvironment)).toBe(true)
    expect(isEnvironmentLostFailureSummary(`Build stopped: ${lostEnvironment}`)).toBe(true)
  })

  it('rejects incidental mentions in summaries', () => {
    expect(isEnvironmentLostFailureSummary('Tests failed in environment_lost parser')).toBe(false)
    expect(isEnvironmentLostFailureSummary('')).toBe(false)
  })
})
