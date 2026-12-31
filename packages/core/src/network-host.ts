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

/** What a Run says where its sandbox does not open the network of an Agent that asks for it. */
export const openNetworkIgnoredLine = ({ sandbox }: { readonly sandbox: string }) =>
  `${sandbox} opens no Agent its network: this Run’s agents reach the default hosts and those a repository, Team or Workspace allows`

/** What a Run says where a Harness left out providers that have only a login (no API key) in `vm`. */
export const loginOnlyProvidersIgnoredLine = ({
  harness,
  providers
}: {
  readonly harness: string
  readonly providers: readonly string[]
}) =>
  `${harness} left out ${providers.length === 1 ? 'provider' : 'providers'} with only a login (no API key) in vm: ${providers.join(', ')}`

/** Why Egress refused a host by its policy. */
export const NetworkHostRefusal = Schema.Literals([
  /** Not listed, or not at that port. */
  'not_allowed',
  'blocked_by_workspace',
  'blocked_by_team',
  /** Its address is private and the host not listed as such, or one no Environment may reach. */
  'private_address'
])

export type NetworkHostRefusal = (typeof NetworkHostRefusal)['Type']

export type RefusedNetworkHost = { readonly host: string; readonly reason: NetworkHostRefusal }

const notListed = 'it is not on the list of hosts and ports this work may reach.'

const refusalSaid = {
  not_allowed: `${notListed} A person can allow it in the Workspace's or the Team's settings.`,
  blocked_by_workspace: "the Workspace blocks it. A person can lift the block in the Workspace's settings.",
  blocked_by_team: "the Team blocks it. A person can lift the block in the Team's settings.",
  private_address:
    'its address is private or one no Environment may reach. A person can allow a host on a private network, and no other, by listing it as private in the kitman.config.ts of the repository.'
} as const satisfies Record<NetworkHostRefusal, string>

/** What Kitman says of a refused host, to people and agents alike. */
export const refusedNetworkHostText = ({ host, reason }: RefusedNetworkHost) =>
  `Kitman refused the connection to ${host}: ${refusalSaid[reason]}`

/** `refusedNetworkHostText` for a program of an agent Step in an Environment, whose agent can ask for the host itself. */
export const refusedNetworkHostTextForAgent = (refused: RefusedNetworkHost) =>
  refused.reason === 'not_allowed'
    ? `Kitman refused the connection to ${refused.host}: ${notListed} If you need it and have the request_network_host tool of the Kitman MCP, ask with it, then go on with other work: it does not wait, and a note tells you the answer.`
    : refusedNetworkHostText(refused)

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

/** Whether one of `hosts` covers the whole of `entry`. */
export const isHostCovered = (hosts: readonly string[], entry: string) => hosts.some(host => covers(host, entry))

export const isHostBlocked = isHostCovered

/** `hosts` without those `blocked` covers. One it covers only in part stays, for a proxy to refuse that part. */
export const withoutBlockedHosts = (hosts: readonly string[], blocked: readonly string[]) =>
  hosts.filter(host => !isHostBlocked(blocked, host))

/** The hosts no Workspace or Team can block, as without them no work runs at all. */
export type UnblockableHosts = {
  /** Kitman's API and storage. */
  readonly kitman: readonly string[]
  /** Where the Workspace's agents reach their models. */
  readonly models: readonly string[]
}

/** Why `host` cannot be blocked, or undefined if it can. A block that covers only part of such a host is refused too. */
export const unblockableReason = (host: string, { kitman, models }: UnblockableHosts) => {
  const protectedHosts = [
    ...kitman.map(name => ({ name, why: "it is Kitman's own, which every Step and check has to reach" })),
    ...models.map(name => ({ name, why: 'agents reach their models there' }))
  ]

  const found = protectedHosts.find(({ name }) => networkHostsOverlap(host, name))

  if (found === undefined) return undefined

  return host.toLowerCase() === found.name.toLowerCase()
    ? `${host} cannot be blocked: ${found.why}`
    : `${host} cannot be blocked, as ${found.name} is needed: ${found.why}`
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

/** What a Work Unit may reach and may not as Kitman holds it now, read by the Runner that has its lease. */
export const WorkUnitNetworkHosts = Schema.Struct({
  /** Names this list: another list has another. */
  revision: Schema.String,
  allowed: Schema.Array(NetworkHost),
  blocked: Schema.Array(BlockedNetworkHost)
})

export type WorkUnitNetworkHosts = (typeof WorkUnitNetworkHosts)['Type']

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

/** An agent's ask to reach a host its Environment was refused. */
export const NetworkHostRequest = Schema.Struct({
  host: NetworkHost,
  reason: Schema.String.check(Schema.isPattern(/\S/u), Schema.isMaxLength(1_000))
})

export type NetworkHostRequest = (typeof NetworkHostRequest)['Type']

/** What proposes a host for a repository: the Run that adds it to `kitman.config.ts`, and its ChangeRequest once open. */
export const NetworkHostProposal = Schema.Struct({
  runId: Id,
  changeRequest: Schema.optionalKey(Schema.Struct({ id: Id, url: Schema.String }))
})

export type NetworkHostProposal = (typeof NetworkHostProposal)['Type']

/** How far a person's answer to an agent's ask for a host reaches, the smallest first. */
export const networkHostReaches = [
  { level: 'run', answer: 'This Run', touches: 'Until it settles, for it and its Child Runs.' },
  {
    level: 'repository',
    answer: 'This repository',
    touches:
      'For this Run at once. For later Runs, a ChangeRequest adds it to the kitman.config.ts of the repository, and it counts once a person merges that.'
  },
  {
    level: 'team',
    answer: 'This Team',
    touches: "For all the Team's agent Steps and checks, until someone removes it.",
    takes: 'Takes a member of the Team, or a Workspace owner or admin.'
  },
  {
    level: 'workspace',
    answer: 'This Workspace',
    touches: "For all the Workspace's agent Steps and checks, until someone removes it.",
    takes: 'Takes a Workspace owner or admin.'
  }
] as const satisfies readonly {
  readonly level: 'run' | 'repository' | 'team' | 'workspace'
  readonly answer: string
  readonly touches: string
  /** Who may give it, of those who may answer the Run's Questions; all of them when left out. */
  readonly takes?: string
}[]

export type NetworkHostReach = (typeof networkHostReaches)[number]

export const refuseNetworkHost = 'Refuse'

/** The host a Question asks a person to allow, with the reason of the agent that asked, in its own words. */
export const NetworkHostQuestion = Schema.Struct({ host: NetworkHost, reason: Schema.optionalKey(Schema.String) })

export type NetworkHostQuestion = (typeof NetworkHostQuestion)['Type']

/** What an agent's ask for a host comes to, told at once. */
export const NetworkHostRequested = Schema.Union([
  Schema.Struct({
    result: Schema.Literals([
      /** A person is asked; their answer reaches the agent as a steer. */
      'requested',
      'already_allowed',
      /** A person refused it earlier in the Run. */
      'refused',
      /** The Step is in no Environment, or may ask nobody. */
      'not_available'
    ])
  }),
  Schema.Struct({ result: Schema.Literal('blocked'), level: BlockedNetworkHost.fields.level })
])

export type NetworkHostRequested = (typeof NetworkHostRequested)['Type']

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
