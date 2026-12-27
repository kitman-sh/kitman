import * as Schema from 'effect/Schema'
import { ActorType, Id, Timestamp } from './common'

const label = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?'

const port = '(?:[1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5])'

/**
 * A host an agent Step or check may also reach: `localhost` or a name with a dot, `*.` and a domain of at least two
 * labels for its subdomains, and an optional `:port`. This is srt's own rule, which refuses its whole settings file
 * over one entry it refuses. A sandbox's network is opened only by an Agent declaring `open`, never by a host.
 */
export const NetworkHost = Schema.String.check(
  Schema.isMaxLength(260),
  Schema.isPattern(
    new RegExp(`^(?:localhost|${label}(?:\\.${label})+|\\*\\.${label}\\.${label}(?:\\.${label})*)(?::${port})?$`, 'u')
  )
)

export const networkHostRefused =
  'A network host is localhost, a name with a dot, or *. and a domain of two or more labels, with an optional :port from 1 to 65535; open network is an Agent declaration, not a host'

/** The last label of a name is no number: `10.4` is another spelling of an address. */
const lastLabel = `(?!(?:[0-9]+|0[xX][0-9A-Fa-f]*)(?::|$))${label}`

const octet = '(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])'

const privateNamePattern = new RegExp(`^(?:${label}\\.)+${lastLabel}(?::${port})?$`, 'u')

const addressPattern = new RegExp(`^(?:${octet}(?:\\.${octet}){3}|\\[[0-9A-Fa-f:.]+\\]):${port}$`, 'u')

export const privateNetworkHostRefused =
  'A private host is one name with a dot, with an optional :port, or one IP address with its port, such as 10.0.0.4:5432 or [fd12::4]:5432; never a range or a wildcard'

/** One host that may have a private address: a name, or an IP address with its port. */
export const PrivateNetworkHost = Schema.String.check(
  Schema.isMaxLength(260),
  Schema.makeFilter(
    host =>
      privateNamePattern.test(host) ||
      (addressPattern.test(host) && URL.canParse(`http://${host}`)) ||
      privateNetworkHostRefused
  )
)

export type PrivateNetworkHost = (typeof PrivateNetworkHost)['Type']

/** What a Run says where its sandbox has no Egress to reach private hosts through. */
export const privateHostsIgnoredLine = ({
  sandbox,
  hosts
}: {
  readonly sandbox: string
  readonly hosts: readonly string[]
}) => `${sandbox} ignores the private hosts in kitman.config.ts, which only the vm sandbox reaches: ${hosts.join(', ')}`

const splitPort = (entry: string) => {
  const lowered = entry.toLowerCase()
  const match = /^(.*):(\d+)$/u.exec(lowered)

  return { name: match?.[1] ?? lowered, port: match?.[2] }
}

const coversName = (one: string, other: string) => (one.startsWith('*.') ? other.endsWith(one.slice(1)) : other === one)

/** Whether `block` covers all `entry` names: `*.domain` every name under it, and one without a port every port. */
const covers = (block: string, entry: string) => {
  const blocked = splitPort(block)
  const { name, port } = splitPort(entry)

  return (blocked.port === undefined || blocked.port === port) && coversName(blocked.name, name)
}

/** Whether some address is in both: neither need cover the whole of the other. */
export const networkHostsOverlap = (one: string, other: string) => {
  const a = splitPort(one)
  const b = splitPort(other)

  return (
    (a.port === undefined || b.port === undefined || a.port === b.port) &&
    (coversName(a.name, b.name) || coversName(b.name, a.name))
  )
}

/** Whether one of `blocked` covers the whole of `entry`. */
export const isHostBlocked = (blocked: readonly string[], entry: string) => blocked.some(block => covers(block, entry))

/** `hosts` without those `blocked` covers. One it covers only in part stays, for a proxy to refuse that part. */
export const withoutBlockedHosts = (hosts: readonly string[], blocked: readonly string[]) =>
  hosts.filter(host => !isHostBlocked(blocked, host))

/** The hosts work cannot do without, each with its port. */
export type UnblockableHosts = {
  /** Kitman's API and storage. */
  readonly kitman: readonly string[]
  readonly models: readonly string[]
}

/** Why `block` may not be blocked, or undefined if it may: it covers one of `hosts`, whole or in part. */
export const unblockableReason = (block: string, { kitman, models }: UnblockableHosts) => {
  const coveredIn = (hosts: readonly string[]) => hosts.find(host => networkHostsOverlap(block, host))
  const own = coveredIn(kitman)

  if (own !== undefined)
    return `${block} cannot be blocked: ${splitPort(own).name} is Kitman's own, and no Step or check runs without it`

  const model = coveredIn(models)

  return model === undefined
    ? undefined
    : `${block} cannot be blocked: agents reach their model at ${splitPort(model).name}`
}

/** What a network host does: `allow` adds to what may be reached, and `block` wins over every allowance. */
export const NetworkHostEffect = Schema.Literals(['allow', 'block'])

export type NetworkHostEffect = (typeof NetworkHostEffect)['Type']

/** A host a Work Unit may not reach, whatever allows it, and whose block it is: the Workspace's when both block it. */
export const BlockedNetworkHost = Schema.Struct({
  host: NetworkHost,
  level: Schema.Literals(['workspace', 'team'])
})

export type BlockedNetworkHost = (typeof BlockedNetworkHost)['Type']

const WorkspaceLevel = Schema.Literal('workspace')

/**
 * Whose agent Steps and checks a host applies to: the whole Workspace's, one Team's, or one Run's and its Child Runs'. A
 * repository names its own in kitman.config.ts. A Run only allows, never blocks.
 */
export const NetworkHostScope = Schema.Union([
  Schema.Struct({ level: WorkspaceLevel }),
  Schema.Struct({ teamId: Id }),
  Schema.Struct({ runId: Id })
])

export type NetworkHostScope = (typeof NetworkHostScope)['Type']

/** Without `teamId` or `runId` it is the Workspace's. */
export const NetworkHostSummary = Schema.Struct({
  host: NetworkHost,
  effect: NetworkHostEffect,
  teamId: Schema.optionalKey(Id),
  runId: Schema.optionalKey(Id),
  addedByActorType: ActorType,
  addedByActorId: Schema.String,
  addedAt: Timestamp
})

export type NetworkHostSummary = (typeof NetworkHostSummary)['Type']

export const NetworkHostList = Schema.Struct({ items: Schema.Array(NetworkHostSummary) })

export type NetworkHostList = (typeof NetworkHostList)['Type']

/**
 * Narrows a listing to the hosts of one level and to one effect; without a level, the Workspace's and every Team's, and
 * without an effect both. A Run's are listed only by its `runId`.
 */
export const NetworkHostQuery = Schema.Struct({
  level: Schema.optionalKey(WorkspaceLevel),
  teamId: Schema.optionalKey(Id),
  runId: Schema.optionalKey(Id),
  effect: Schema.optionalKey(NetworkHostEffect)
})

export type NetworkHostQuery = (typeof NetworkHostQuery)['Type']
