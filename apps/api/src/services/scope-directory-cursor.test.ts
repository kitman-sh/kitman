import { describe, expect, test } from 'vitest'
import {
  decodeScopeDirectoryCursor,
  encodeScopeDirectoryCursor,
  scopeDirectoryAuthorizationDigest
} from './scope-directory-cursor'

describe('scope directory cursor', () => {
  test('preserves its established byte-for-byte wire format', () => {
    const secret = 'golden-secret'
    const authorizationDigest = scopeDirectoryAuthorizationDigest('human:user-1', secret)

    expect(authorizationDigest).toBe('zm5t8gZAoQilCO20O-su-8')
    expect(
      encodeScopeDirectoryCursor(
        {
          directory: 'teams',
          workspaceId: 'workspace-1',
          authorizationDigest,
          role: 'admin',
          memberId: 'member-1',
          limit: 50,
          lastId: 'project-9'
        },
        secret
      )
    ).toBe(
      'eyJ2IjoxLCJkIjoicCIsInciOiJ3b3Jrc3BhY2UtMSIsImEiOiJ6bTV0OGdaQW9RaWxDTzIwTy1zdS04IiwiciI6ImFkbWluIiwibSI6Im1lbWJlci0xIiwibCI6NTAsImkiOiJwcm9qZWN0LTkifQ.aS-I5_1-NnOaSxOi7Z0rS5'
    )
  })

  test('is opaque, fixed-bounded, and bound to directory, workspace, actor, and limit', () => {
    const secret = 'test-secret'
    const authorizationDigest = scopeDirectoryAuthorizationDigest('human:user-1', secret)
    const workspaceId = 'w'.repeat(128)

    const cursor = encodeScopeDirectoryCursor(
      {
        directory: 'teams',
        workspaceId,
        authorizationDigest,
        limit: 50,
        lastId: 'x'.repeat(128)
      },
      secret
    )

    expect(cursor).not.toContain(workspaceId)
    expect(cursor).not.toContain('user-1')
    expect(cursor.length).toBeLessThanOrEqual(512)
    expect(
      decodeScopeDirectoryCursor(
        cursor,
        {
          directory: 'teams',
          workspaceId,
          authorizationDigest,
          limit: 50
        },
        secret
      )
    ).toMatchObject({ lastId: 'x'.repeat(128) })
    expect(
      decodeScopeDirectoryCursor(
        cursor,
        {
          directory: 'teams',
          workspaceId: 'workspace-2',
          authorizationDigest,
          limit: 50
        },
        secret
      )
    ).toBeUndefined()
    expect(
      decodeScopeDirectoryCursor(
        cursor,
        {
          directory: 'workspaces',
          authorizationDigest,
          limit: 50
        },
        secret
      )
    ).toBeUndefined()
    expect(
      decodeScopeDirectoryCursor(
        cursor,
        {
          directory: 'teams',
          workspaceId,
          authorizationDigest: scopeDirectoryAuthorizationDigest('human:user-2', secret),
          limit: 50
        },
        secret
      )
    ).toBeUndefined()
  })

  test('rejects tampering and overlong boundaries', () => {
    const secret = 'test-secret'
    const authorizationDigest = scopeDirectoryAuthorizationDigest('human:user-1', secret)
    expect(() =>
      encodeScopeDirectoryCursor(
        {
          directory: 'workspaces',
          authorizationDigest,
          limit: 50,
          lastId: 'x'.repeat(129)
        },
        secret
      )
    ).toThrow('Invalid scope directory cursor boundary')

    const cursor = encodeScopeDirectoryCursor(
      {
        directory: 'workspaces',
        authorizationDigest,
        limit: 50,
        lastId: 'workspace-1'
      },
      secret
    )

    expect(
      decodeScopeDirectoryCursor(
        `${cursor.slice(0, -1)}x`,
        {
          directory: 'workspaces',
          authorizationDigest,
          limit: 50
        },
        secret
      )
    ).toBeUndefined()
  })

  test('preserves cursor role bindings and enforces expected role checks', () => {
    const secret = 'test-secret'
    const authorizationDigest = scopeDirectoryAuthorizationDigest('human:user-1', secret)

    const cursor = encodeScopeDirectoryCursor(
      {
        directory: 'teams',
        workspaceId: 'workspace-1',
        authorizationDigest,
        role: 'admin',
        memberId: 'membership-1',
        limit: 50,
        lastId: 'team-0001'
      },
      secret
    )

    expect(
      decodeScopeDirectoryCursor(
        cursor,
        {
          directory: 'teams',
          workspaceId: 'workspace-1',
          authorizationDigest,
          limit: 50,
          role: 'admin',
          memberId: 'membership-1'
        },
        secret
      )
    ).toMatchObject({ role: 'admin', lastId: 'team-0001' })
    expect(
      decodeScopeDirectoryCursor(
        cursor,
        {
          directory: 'teams',
          workspaceId: 'workspace-1',
          authorizationDigest,
          limit: 50,
          role: 'admin',
          memberId: 'membership-2'
        },
        secret
      )
    ).toBeUndefined()
    expect(
      decodeScopeDirectoryCursor(
        cursor,
        {
          directory: 'teams',
          workspaceId: 'workspace-1',
          authorizationDigest,
          limit: 50,
          role: 'member',
          memberId: 'membership-1'
        },
        secret
      )
    ).toBeUndefined()
    expect(
      decodeScopeDirectoryCursor(
        cursor,
        {
          directory: 'teams',
          workspaceId: 'workspace-1',
          authorizationDigest,
          limit: 50,
          role: 'admin',
          memberId: 'membership-1'
        },
        secret
      )
    ).toMatchObject({ memberId: 'membership-1', role: 'admin', lastId: 'team-0001' })
  })
})
