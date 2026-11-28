import { describe, expect, test } from 'vitest'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { assertRunAuthorization } from './run.store'

const actor = { actorType: 'human' as const, actorId: 'human-1' }

function authorization(overrides: Partial<Parameters<typeof assertRunAuthorization>[0]> = {}) {
  return {
    actor,
    workspaceId: 'workspace-1',
    canRead: true,
    canWrite: true,
    ...overrides
  }
}

describe('RunStore authorization seam', () => {
  test('fails closed for a cross-workspace reference without revealing existence', () => {
    expect(() => assertRunAuthorization(authorization(), 'workspace-2', undefined, true)).toThrow(
      ApplicationNotFoundError
    )
  })

  test('distinguishes forbidden mutation from an authorized read', () => {
    expect(() => assertRunAuthorization(authorization({ canWrite: false }), 'workspace-1', undefined, true)).toThrow(
      ApplicationError
    )
    expect(() =>
      assertRunAuthorization(authorization({ canWrite: false }), 'workspace-1', undefined, false)
    ).not.toThrow()
  })

  test('requires team scope to match the authorized team', () => {
    expect(() => assertRunAuthorization(authorization({ teamId: 'team-1' }), 'workspace-1', 'team-2', true)).toThrow(
      ApplicationNotFoundError
    )
  })
})
