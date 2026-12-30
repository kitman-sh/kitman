import { BlockedNetworkHost, NetworkHost, PrivateNetworkHost } from '@kitman/core'
import * as Schema from 'effect/Schema'
import { canonicalHost, egressAllowed, egressBlocked } from '../egress-proxy'
import { Work } from '../environment/environment-sizes'
import { type SecretRegistry, SecretUse } from '../secret-proxy'
import type { RefusalReason } from './refusal'

/** smolvm's `mediationMachineId`, new at each start and resume of a VM. */
export const VmId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/u)).pipe(Schema.brand('VmId'))

export type VmId = typeof VmId.Type

/**
 * What each reference of one Environment is swapped for, and at which hosts. A revoked one has no value left, and keeps
 * its hosts so that a request that still carries it is seen, and refused.
 */
export const EnvironmentSecrets = Schema.Record(
  Schema.String,
  Schema.Struct({
    value: Schema.optionalKey(Schema.String),
    hosts: Schema.Array(Schema.String),
    /** The one image repository of a registry it is swapped for. */
    repository: Schema.optionalKey(Schema.String),
    /** What it is held to at its hosts, where its value may do more. */
    use: Schema.optionalKey(SecretUse)
  })
)

export type EnvironmentSecrets = typeof EnvironmentSecrets.Type

/** What one Environment may reach, and whose work is in it. */
export const EnvironmentPolicy = Schema.Struct({
  allowed: Schema.Array(NetworkHost),
  /** The hosts of `kitman.config.ts` that may also have a private address. */
  privateHosts: Schema.optionalKey(Schema.Array(PrivateNetworkHost)),
  /** Wins over `allowed` and `privateHosts`. */
  blocked: Schema.Array(BlockedNetworkHost),
  /** Names the certificate the Environment trusts, by `certificateId`; none before it was given one. */
  trusts: Schema.optionalKey(Schema.String),
  work: Work,
  secrets: Schema.optionalKey(EnvironmentSecrets)
})

export type EnvironmentPolicy = typeof EnvironmentPolicy.Type

/** The references of `secrets` that are meant for `host:port`, revoked ones too. */
export const secretsFor = (secrets: EnvironmentSecrets | undefined, host: string, port: number) =>
  Object.entries(secrets ?? {}).flatMap(([reference, { hosts }]) =>
    egressAllowed(hosts, host, port) ? [reference] : []
  )

/** The hosts of `secrets` that a connection to `port` can be for, each with its Secret's reference. */
export const secretHostsAt = (secrets: EnvironmentSecrets | undefined, port: number) =>
  Object.entries(secrets ?? {}).flatMap(([reference, { hosts }]) =>
    hosts.flatMap(host => {
      const [name = '', named] = host.split(':')

      return named === undefined || Number(named) === port ? [{ reference, name, namesPort: named !== undefined }] : []
    })
  )

/** What each reference of `secrets` that still works is swapped for. */
export const secretRegistryOf = (secrets: EnvironmentSecrets | undefined): SecretRegistry =>
  Object.fromEntries(
    Object.entries(secrets ?? {}).flatMap(([reference, { value, ...bound }]) =>
      value === undefined ? [] : [[reference, { value, ...bound }]]
    )
  )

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

/** Whether `policy` lets `host`, a name or an address in its canonical spelling, have a private address at `port`. */
export const listedAsPrivate = ({ privateHosts = [] }: EnvironmentPolicy, host: string, port: number) =>
  privateHosts.some(entry => {
    const [, address, name = address ?? '', entryPort] = /^(?:\[(.*)\]|([^:]*))(?::(\d+))?$/u.exec(entry) ?? []

    return (entryPort === undefined || Number(entryPort) === port) && canonicalHost(name) === host
  })

/** Why `policy` refuses `host:port`, or undefined if it lets it through. */
export const policyReason = (policy: EnvironmentPolicy, host: string, port: number): RefusalReason | undefined =>
  blockedReason(policy, host, port) ??
  (egressAllowed(policy.allowed, host, port) || listedAsPrivate(policy, host, port) ? undefined : 'not_allowed')
