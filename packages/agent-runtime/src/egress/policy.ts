import { BlockedNetworkHost, NetworkHost } from '@kitman/core'
import * as Schema from 'effect/Schema'
import { egressAllowed, egressBlocked } from '../egress-proxy'
import { Work } from '../environment/environment-sizes'
import type { RefusalReason } from './refusal'

/** smolvm's `mediationMachineId`, new at each start and resume of a VM. */
export const VmId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/u)).pipe(Schema.brand('VmId'))

export type VmId = typeof VmId.Type

/** What one Environment may reach, and whose work is in it. */
export const EnvironmentPolicy = Schema.Struct({
  allowed: Schema.Array(NetworkHost),
  /** Wins over `allowed`. */
  blocked: Schema.Array(BlockedNetworkHost),
  work: Work
})

export type EnvironmentPolicy = typeof EnvironmentPolicy.Type

const levels = ['workspace', 'team'] as const

/** Why `policy` blocks `host:port`, or undefined if it does not. The Workspace's block is named before the Team's. */
export const blockedReason = (policy: EnvironmentPolicy, host: string, port: number): RefusalReason | undefined => {
  const level = levels.find(level =>
    egressBlocked(
      policy.blocked.flatMap(entry => (entry.level === level ? [entry.host] : [])),
      host,
      port
    )
  )

  return level === undefined ? undefined : `blocked_by_${level}`
}

/** Why `policy` refuses `host:port`, or undefined if it lets it through. */
export const policyReason = (policy: EnvironmentPolicy, host: string, port: number): RefusalReason | undefined =>
  blockedReason(policy, host, port) ?? (egressAllowed(policy.allowed, host, port) ? undefined : 'not_allowed')
