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

/** Where a host applies: one Team's agent Steps and checks, or those of one RepoBinding's Runs. */
export const NetworkHostScope = Schema.Union([Schema.Struct({ teamId: Id }), Schema.Struct({ repoBindingId: Id })])

export type NetworkHostScope = (typeof NetworkHostScope)['Type']

export const NetworkHostSummary = Schema.Struct({
  host: NetworkHost,
  teamId: Schema.optionalKey(Id),
  repoBindingId: Schema.optionalKey(Id),
  addedByActorType: ActorType,
  addedByActorId: Schema.String,
  addedAt: Timestamp
})

export type NetworkHostSummary = (typeof NetworkHostSummary)['Type']

export const NetworkHostList = Schema.Struct({ items: Schema.Array(NetworkHostSummary) })

export type NetworkHostList = (typeof NetworkHostList)['Type']

/** Narrows a listing to a Team's or a RepoBinding's hosts; every host of the Workspace without either. */
export const NetworkHostQuery = Schema.Struct({
  teamId: Schema.optionalKey(Id),
  repoBindingId: Schema.optionalKey(Id)
})

export type NetworkHostQuery = (typeof NetworkHostQuery)['Type']
