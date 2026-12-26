import type { BlockedNetworkHost } from '@kitman/core'
import type { VmId } from './policy'

export type RefusalReason =
  /** It did not come from smolvm, by its first bytes. */
  | 'not_the_engine'
  | 'wrong_token'
  | 'unknown_vm'
  /** Neither a ClientHello nor an HTTP request named one host in time. */
  | 'no_name'
  | `blocked_by_${BlockedNetworkHost['level']}`
  | 'not_allowed'
  /** The name could not be looked up, or has no address. */
  | 'not_found'
  /** The name has only addresses that are private, loopback, link-local, cloud metadata or the machine's own. */
  | 'private_address'
  | 'unreachable'

/** A connection Egress refused. It never holds what the connection carried. */
export type Refusal = {
  readonly vm?: VmId
  readonly host?: string
  readonly port?: number
  readonly reason: RefusalReason
}

export const refusalLine = ({ vm, host, port, reason }: Refusal) =>
  JSON.stringify({ event: 'egress_refused', vm, host, port, reason })
