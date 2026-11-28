import type { Me } from '@kitman/core'

export type AuthIdentity = Pick<Me, 'actorType' | 'actorId' | 'credentialType'>

export function authIdentityFor(me: Me): AuthIdentity {
  return {
    actorType: me.actorType,
    actorId: me.actorId,
    credentialType: me.credentialType
  }
}

export function sameAuthIdentity(left: AuthIdentity | null, right: AuthIdentity | null) {
  return (
    left !== null &&
    right !== null &&
    left.actorType === right.actorType &&
    left.actorId === right.actorId &&
    left.credentialType === right.credentialType
  )
}

export function authIdentityChanged(previous: AuthIdentity | null, next: AuthIdentity) {
  return previous !== null && !sameAuthIdentity(previous, next)
}
