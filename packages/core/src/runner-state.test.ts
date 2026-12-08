import { describe, expect, test } from 'vitest'
import {
  DefaultRunnerHeartbeatStaleAfterSeconds,
  runnerCredentialStatus,
  runnerState,
  type RunnerProblem
} from './runner'

const now = new Date('2026-10-25T12:00:00.000Z')

const secondsAgo = (seconds: number) => new Date(now.getTime() - seconds * 1000).toISOString()

const sandboxMissing: RunnerProblem = {
  code: 'sandbox_missing',
  message: 'Docker is not running on this machine.',
  fix: 'Start Docker, then run `kitman runner restart`.',
  startedAt: secondsAgo(600)
}

describe('What a Runner is doing', () => {
  test('a fresh heartbeat and no Problem is online', () => {
    expect(runnerState({ lastHeartbeatAt: secondsAgo(5), problems: [] }, now)).toEqual({ kind: 'online' })
  })

  test('a heartbeat older than the staleness window is offline since that heartbeat', () => {
    const lastHeartbeatAt = secondsAgo(DefaultRunnerHeartbeatStaleAfterSeconds + 1)

    expect(runnerState({ lastHeartbeatAt, problems: [] }, now)).toEqual({ kind: 'offline', since: lastHeartbeatAt })
    expect(runnerState({ lastHeartbeatAt: secondsAgo(3 * 24 * 60 * 60), problems: [] }, now)).toMatchObject({
      kind: 'offline'
    })
  })

  test('a Runner that never heartbeat is offline with no time', () => {
    expect(runnerState({ problems: [] }, now)).toEqual({ kind: 'offline' })
  })

  test('any open Problem needs attention, online while it heartbeats', () => {
    const heartbeats = [
      { lastHeartbeatAt: secondsAgo(5), online: true },
      { lastHeartbeatAt: secondsAgo(3 * 24 * 60 * 60), online: false },
      { lastHeartbeatAt: undefined, online: false }
    ]

    for (const { lastHeartbeatAt, online } of heartbeats)
      expect(
        runnerState(
          { ...(lastHeartbeatAt === undefined ? undefined : { lastHeartbeatAt }), problems: [sandboxMissing] },
          now
        )
      ).toEqual({ kind: 'needs_attention', problems: [sandboxMissing], online })
  })
})

describe("A Runner's credential status", () => {
  test('is never provisioned with no host', () => {
    expect(runnerCredentialStatus({ identity: 'active' })).toBe('never_provisioned')
  })

  test('is revoked when the identity or the host is revoked', () => {
    expect(runnerCredentialStatus({ identity: 'revoked', host: 'active' })).toBe('revoked')
    expect(runnerCredentialStatus({ identity: 'active', host: 'revoked' })).toBe('revoked')
  })

  test('is active otherwise', () => {
    expect(runnerCredentialStatus({ identity: 'active', host: 'active' })).toBe('active')
    expect(runnerCredentialStatus({ identity: 'expired', host: 'active' })).toBe('active')
  })
})
