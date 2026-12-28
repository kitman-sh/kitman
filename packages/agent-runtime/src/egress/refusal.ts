import type { BlockedNetworkHost } from '@kitman/core'
import * as Schema from 'effect/Schema'
import type { VmId } from './policy'

export type RefusalReason =
  /** It did not come from smolvm, by its first bytes. */
  | 'not_the_engine'
  | 'wrong_token'
  | 'unknown_vm'
  /** Neither a ClientHello nor an HTTP request named one host in time, and the policy does not list its address. */
  | 'no_name'
  | `blocked_by_${BlockedNetworkHost['level']}`
  | 'not_allowed'
  /** The name could not be looked up, or has no address. */
  | 'not_found'
  /**
   * The host has only addresses that are loopback, link-local, cloud metadata or the machine's own, or private ones the
   * policy does not list it for.
   */
  | 'private_address'
  | 'unreachable'
  /** The Environment does not trust an authority that Egress has the key of, so no reference can be swapped for it. */
  | 'no_authority'
  | SecretRefusalReason

/**
 * `secret_refused` is a request that carried a reference where it is not swapped, and `secret_not_in_header` a
 * connection to a Secret's host that is not HTTP, so no header can carry the Secret.
 */
export const SecretRefusalReason = Schema.Literals(['secret_refused', 'secret_not_in_header'])

export type SecretRefusalReason = typeof SecretRefusalReason.Type

/** A connection Egress refused. It never holds what the connection carried. */
export type Refusal = {
  readonly vm?: VmId
  readonly host?: string
  readonly port?: number
  readonly reason: RefusalReason
  /** The Secret's reference, never its value. */
  readonly reference?: string
}

export const refusalLine = ({ vm, host, port, reason, reference }: Refusal) =>
  JSON.stringify({ event: 'egress_refused', vm, host, port, reason, reference })
