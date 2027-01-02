import * as Schema from 'effect/Schema'
import { ActorType, Id, Timestamp } from './common'

/** A Kit's name, from its `package.json`. */
export const KitName = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(214),
  Schema.isPattern(new RegExp('^(@[a-z0-9-~][a-z0-9-._~]*/)?[a-z0-9-~][a-z0-9-._~]*$', 'u'))
)

export const KitDigest = Schema.String.check(Schema.isPattern(new RegExp('^[a-f0-9]{64}$', 'u')))

export const KitLayer = Schema.Union([Schema.Literal('team'), Schema.Literal('workspace')])

export type KitLayer = (typeof KitLayer)['Type']

export const KitProvenance = Schema.Struct({
  repository: Schema.optionalKey(Schema.String),
  commit: Schema.optionalKey(Schema.String),
  clean: Schema.Boolean
})

export type KitProvenance = (typeof KitProvenance)['Type']

/** A built bundle, base64-encoded. */
export const KitBundleUpload = Schema.Struct({ bundle: Schema.String.check(Schema.isMinLength(1)) })

export type KitBundleUpload = (typeof KitBundleUpload)['Type']

const kitBuild = {
  name: KitName,
  /** The Team layer; without it, the Workspace's. */
  teamId: Schema.optionalKey(Id),
  digest: KitDigest,
  /** As the build read them out: `loops`, `agents`, and any other kind the Kit declares. */
  declarations: Schema.Record(Schema.String, Schema.Unknown),
  protocolVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  provenance: KitProvenance
}

/** A Kit already built and its bundle uploaded, to plan. */
export const KitPlanRequest = Schema.Struct(kitBuild)

export type KitPlanRequest = (typeof KitPlanRequest)['Type']

/** Deploys against the version the plan was made from; `null` when the Kit has none yet. */
export const KitDeployRequest = Schema.Struct({
  ...kitBuild,
  expectedVersion: Schema.Union([Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)), Schema.Null])
})

export type KitDeployRequest = (typeof KitDeployRequest)['Type']

const { name: _name, teamId: _teamId, ...devBuild } = kitBuild

/** A build of the author's working tree, to run with `kitman dev` and resolve for no one. */
export const KitDevRequest = Schema.Struct(devBuild)

export type KitDevRequest = (typeof KitDevRequest)['Type']

export const KitDevVersion = Schema.Struct({ id: Id, digest: KitDigest, loops: Schema.Array(Schema.String) })

export type KitDevVersion = (typeof KitDevVersion)['Type']

const KitChanges = Schema.Struct({
  created: Schema.Array(Schema.String),
  changed: Schema.Array(Schema.String),
  removed: Schema.Array(Schema.String)
})

const KitPlanConflict = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('id_taken'),
    resource: Schema.Union([Schema.Literal('loop'), Schema.Literal('agent')]),
    id: Schema.String,
    kit: Schema.String
  }),
  Schema.Struct({ kind: Schema.Literal('not_for_team'), declaration: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal('schedule_team'),
    key: Schema.String,
    problem: Schema.Union([Schema.Literal('missing'), Schema.Literal('not_allowed'), Schema.Literal('unknown')])
  }),
  Schema.Struct({
    kind: Schema.Literal('loop_unresolved'),
    record: Schema.Literal('schedule'),
    key: Schema.String,
    loop: Schema.String
  })
])

/** The kinds of record a Kit owns, apart from its Loops and Agents. */
const OwnedRecordKind = Schema.Literal('schedule')

const KitRecordChanges = Schema.Struct({
  created: Schema.Array(Schema.String),
  changed: Schema.Array(Schema.String),
  removed: Schema.Array(Schema.String),
  /** Unowned records of the same name a first deploy takes over, by key. */
  adopted: Schema.Array(Schema.Struct({ key: Schema.String, id: Schema.String }))
})

/** A field of a Kit-owned record edited since the deploy, which the next deploy resets. */
export const KitDrift = Schema.Struct({
  kind: OwnedRecordKind,
  key: Schema.String,
  field: Schema.String,
  /** As the Kit last deployed it. */
  declared: Schema.Unknown,
  live: Schema.Unknown,
  changedBy: Schema.optionalKey(Schema.Struct({ actorType: Schema.String, actorId: Schema.String })),
  changedAt: Schema.optionalKey(Timestamp)
})

export type KitDrift = (typeof KitDrift)['Type']

const KitPlanWarning = Schema.Struct({
  kind: Schema.Literal('still_named'),
  resource: Schema.Union([Schema.Literal('loop'), Schema.Literal('agent')]),
  id: Schema.String,
  record: Schema.String
})

export const KitPlanResult = Schema.Struct({
  name: KitName,
  layer: KitLayer,
  currentVersion: Schema.Union([Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)), Schema.Null]),
  /** The commit the current version was built from; a deploy must descend from it. */
  currentCommit: Schema.optionalKey(Schema.String),
  loops: KitChanges,
  agents: KitChanges,
  schedules: KitRecordChanges,
  drift: Schema.Array(KitDrift),
  conflicts: Schema.Array(KitPlanConflict),
  /** Loops and Agents the deploy removes that records outside the Kit still name. */
  warnings: Schema.Array(KitPlanWarning),
  /** Declared Secrets with no value in the Kit's layer; a Run that reads one is refused. */
  secretsWithoutValue: Schema.Array(Schema.String)
})

export type KitPlanResult = (typeof KitPlanResult)['Type']

export const KitVersionSummary = Schema.Struct({
  number: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  digest: KitDigest,
  protocolVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  provenance: KitProvenance,
  deployedByActorType: ActorType,
  deployedByActorId: Schema.String,
  /** The Deploy Binding a pipeline deployed it through; a person deployed it when absent. */
  deployBindingId: Schema.optionalKey(Id),
  /** The Kits it carries, each with its setup archive's digest. */
  carried: Schema.optionalKey(Schema.Array(Schema.Struct({ name: KitName, version: Schema.String, setup: KitDigest }))),
  deployedAt: Timestamp,
  status: Schema.Union([
    Schema.Literal('current'),
    Schema.Literal('superseded'),
    Schema.Literal('dev'),
    Schema.Literal('removed')
  ])
})

export type KitVersionSummary = (typeof KitVersionSummary)['Type']

const kitFields = {
  name: KitName,
  layer: KitLayer,
  teamId: Schema.optionalKey(Id),
  current: Schema.optionalKey(KitVersionSummary),
  loops: Schema.Array(Schema.String),
  agents: Schema.Array(Schema.String)
}

export const KitSummary = Schema.Struct(kitFields)

export type KitSummary = (typeof KitSummary)['Type']

export const KitList = Schema.Struct({ items: Schema.Array(KitSummary) })

export type KitList = (typeof KitList)['Type']

/** A Kit with every version, newest first. */
export const KitDetail = Schema.Struct({
  ...kitFields,
  versions: Schema.Array(KitVersionSummary),
  /** The Schedules the Kit owns, by declared key. */
  schedules: Schema.Array(Schema.Struct({ key: Schema.String, id: Id, name: Schema.optionalKey(Schema.String) })),
  drift: Schema.Array(KitDrift)
})

export type KitDetail = (typeof KitDetail)['Type']

export const KitScopeQuery = Schema.Struct({ teamId: Schema.optionalKey(Id) })

/** A Workspace owner's or admin's trust in one repository branch to deploy one Kit to one layer from CI. */
export const DeployBinding = Schema.Struct({
  id: Id,
  repoBindingId: Id,
  /** The RepoBinding's repository, as `owner/name`. */
  repository: Schema.String,
  branch: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  kitName: KitName,
  layer: KitLayer,
  teamId: Schema.optionalKey(Id),
  createdByUserId: Schema.String,
  createdAt: Timestamp
})

export type DeployBinding = (typeof DeployBinding)['Type']

/** Binds a RepoBinding's branch to a Kit in a Team's layer, or the Workspace's without `teamId`. */
export const DeployBindingCreate = Schema.Struct({
  repoBindingId: Id,
  branch: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  kitName: KitName,
  teamId: Schema.optionalKey(Id)
})

export type DeployBindingCreate = (typeof DeployBindingCreate)['Type']

export const DeployBindingList = Schema.Struct({ items: Schema.Array(DeployBinding) })

export type DeployBindingList = (typeof DeployBindingList)['Type']

/** The official Kit a new Workspace installs, whose Loops its Task Types start. */
export const defaultKitName = '@kitman-sh/software-engineering'

/** A pre-protocol-7 Kit bundle asked in the retired legacy Question shape. */
export class KitOutdated extends Schema.TaggedError<KitOutdated>()('KitOutdated', {
  kit: Schema.String,
  builtWith: Schema.Int,
  updateTo: Schema.NullOr(Schema.String)
}) {
  readonly code = 'KitOutdated'

  override get message() {
    return this.updateTo === null
      ? `${this.kit} was built with Runner RPC protocol ${this.builtWith}, which predates the decision schema (protocol 7), and no release of ${this.kit} built for protocol 7 or later is published yet.`
      : `${this.kit} was built with Runner RPC protocol ${this.builtWith}, which predates the decision schema (protocol 7). Update ${this.kit} to ${this.updateTo} and retry the Run.`
  }
}
