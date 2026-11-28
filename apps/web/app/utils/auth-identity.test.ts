import type { Me } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { authIdentityChanged, authIdentityFor, sameAuthIdentity } from './auth-identity'

const humanSession: Me = {
  actorType: 'human',
  actorId: 'user-1',
  userId: 'user-1',
  credentialType: 'human_session'
}

describe('authentication identity', () => {
  test('uses actor type, actor id, and credential type as the cache boundary', () => {
    const identity = authIdentityFor(humanSession)

    expect(sameAuthIdentity(identity, authIdentityFor({ ...humanSession }))).toBe(true)
    expect(
      sameAuthIdentity(identity, authIdentityFor({ ...humanSession, actorType: 'human', actorId: 'user-2' }))
    ).toBe(false)
    expect(sameAuthIdentity(identity, authIdentityFor({ ...humanSession, credentialType: 'human_oauth' }))).toBe(false)
  })

  test('does not treat the first observed identity as a change', () => {
    expect(authIdentityChanged(null, authIdentityFor(humanSession))).toBe(false)
    expect(
      authIdentityChanged(authIdentityFor(humanSession), authIdentityFor({ ...humanSession, actorId: 'user-2' }))
    ).toBe(true)
  })
})
