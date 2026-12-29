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
  /** The Environment does not trust an authority that Egress has the key of, so no reference can be swapped for it. */
  | 'no_authority'
  | SecretRefusalReason

/**
 * `secret_refused` is a request that carried a reference where it is not swapped, and `secret_not_in_header` a
 * connection to a Secret's host that is not HTTP, so no header can carry the Secret.
 */
export const SecretRefusalReason = Schema.Literals(['secret_refused', 'secret_not_in_header'])

export type SecretRefusalReason = typeof SecretRefusalReason.Type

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
  /** The Secret's reference, never its value. */
  readonly reference?: string
}

export const refusalLine = ({ vm, host, port, reason, reference }: Refusal) =>
  JSON.stringify({ event: 'egress_refused', vm, host, port, reason, reference })
