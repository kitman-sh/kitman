import { NetworkHostRefusal, type RefusedNetworkHost, refusedNetworkHostText } from '@kitman/core'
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

/** What a check's output says of a host its Environment was refused. */
export const refusedHostLine = (refused: RefusedNetworkHost) =>
  `network_host_refused: ${refusedNetworkHostText(refused)}`

/** How much of a summary's line may name hosts beyond its first. */
const otherHostsLength = 120

/**
 * At most one line for each reason, however many hosts were refused: a tail kept of the output has to keep what the check
 * itself printed last.
 */
export const refusedHostsSummary = (refused: readonly RefusedNetworkHost[]) =>
  NetworkHostRefusal.literals.flatMap(reason => {
    const [first, ...others] = refused.filter(host => host.reason === reason)

    if (first === undefined) return []

    if (others.length === 0) return [refusedHostLine(first)]
    const named: string[] = []

    for (const { host } of others) {
      if ([...named, host].join(', ').length > otherHostsLength) break
      named.push(host)
    }

    const unnamed = others.length - named.length
    const rest = [...named, ...(unnamed === 0 ? [] : [`${unnamed} more`])].join(', ')

    return [`${refusedHostLine(first)} Refused for the same reason: ${rest}.`]
  })

/** A connection Egress refused. It never holds what the connection carried. */
export type Refusal = {
  readonly vm?: VmId
  readonly host?: string
  readonly port?: number
  readonly reason: RefusalReason
}

export const refusalLine = ({ vm, host, port, reason }: Refusal) =>
  JSON.stringify({ event: 'egress_refused', vm, host, port, reason })
