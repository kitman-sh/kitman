import * as Schema from 'effect/Schema'
import { Id } from './common'

/** What can move between the Workspace and one of its Teams. */
export const OwnedKind = Schema.Literals(['repository', 'memory', 'decision', 'secret'])

/** The new owner: a Team, or the Workspace when `team` is null. */
export const OwnerChange = Schema.Struct({ team: Schema.Union([Id, Schema.Null]) })

export const OwnerMoved = Schema.Struct({ kind: OwnedKind, id: Id, team: Schema.Union([Id, Schema.Null]) })

export type OwnedKind = (typeof OwnedKind)['Type']

export type OwnerChange = (typeof OwnerChange)['Type']

export type OwnerMoved = (typeof OwnerMoved)['Type']
