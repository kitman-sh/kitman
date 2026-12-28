import { NetworkHostRefusal, type RefusedNetworkHost } from '@kitman/core'
import * as Schema from 'effect/Schema'
import type { VmId } from './policy'

export type RefusalReason =
  | NetworkHostRefusal
  /** It did not come from smolvm, by its first bytes. */
  | 'not_the_engine'
  | 'wrong_token'
  | 'unknown_vm'
  /** Neither a ClientHello nor an HTTP request named one host in time, and the policy does not list its address. */
  | 'no_name'
  /** The name could not be looked up, or has no address. */
  | 'not_found'
  | 'unreachable'

/** Whether a policy refused the host, and not a failure to reach it, which a program may well try again. */
export const isHostRefusal = Schema.is(NetworkHostRefusal)

/** A host a VM was refused, and when it last was, in milliseconds since the epoch. */
export type RefusedHost = RefusedNetworkHost & { readonly at: number }

/** A connection Egress refused. It never holds what the connection carried. */
export type Refusal = {
  readonly vm?: VmId
  readonly host?: string
  readonly port?: number
  readonly reason: RefusalReason
}

export const refusalLine = ({ vm, host, port, reason }: Refusal) =>
  JSON.stringify({ event: 'egress_refused', vm, host, port, reason })
