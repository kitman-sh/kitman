import * as Schema from 'effect/Schema'
import { Timestamp } from './common'
import { InputSource, InputSourceLayers } from './input-defaults'
import { ReleaseScopeProjectKind } from './mission-persisted-values'
import { Release, ReleaseTask } from './release'
import { RepoBindingProvider } from './repo-binding'
import { forgeReportsConflict } from './target-branch'

/**
 * How the ChangeRequest that delivers a target branch stands against the branch it merges into, as the forge last told
 * Kitman: `level` when it can merge as it is, `behind` when the branch it merges into moved on, `conflicted` when they
 * conflict, `unknown` while the forge has not said.
 */
export const DeliveryState = Schema.Literals(['level', 'behind', 'conflicted', 'unknown'])

export type DeliveryState = typeof DeliveryState.Type

const behindStates: readonly string[] = ['behind', 'need_rebase']

/**
 * Merge states in which the forge compared the branches and found them mergeable, whatever else, such as a review or a
 * pipeline, the merge waits on. Any other, such as `checking` or Kitman's own `protection_missing`, says nothing of them.
 */
const levelStates: readonly string[] = [
  // GitHub
  'clean',
  'blocked',
  'unstable',
  'has_hooks',
  // GitLab
  'mergeable',
  'ci_must_pass',
  'ci_still_running',
  'discussions_not_resolved',
  'draft_status',
  'not_approved',
  'requested_changes',
  'blocked_status',
  'jira_association_missing',
  'external_status_checks'
]

/** A ChangeRequest's delivery state from the mergeability its forge's Events reported. */
export const deliveryState = (reported: {
  readonly conflicts?: boolean | undefined
  readonly mergeState?: string | undefined
}): DeliveryState => {
  if (forgeReportsConflict(reported)) return 'conflicted'

  if (reported.mergeState === undefined) return 'unknown'

  if (behindStates.includes(reported.mergeState)) return 'behind'

  return levelStates.includes(reported.mergeState) ? 'level' : 'unknown'
}

export const deliveryStateWords = {
  level: 'level with',
  behind: 'behind',
  conflicted: 'in conflict with',
  unknown: 'not yet compared with'
} as const satisfies { readonly [state in DeliveryState]: string }

/** A ChangeRequest as a Project's page names it. */
export const MissionChangeRequest = Schema.Struct({
  id: Schema.String,
  provider: RepoBindingProvider,
  number: Schema.String,
  title: Schema.String,
  url: Schema.String
})

export type MissionChangeRequest = typeof MissionChangeRequest.Type

/** The open ChangeRequest from a Project's target branch into the branch it delivers into. */
export const DeliveringChangeRequest = Schema.Struct({
  ...MissionChangeRequest.fields,
  sourceBranch: Schema.String,
  targetBranch: Schema.String,
  draft: Schema.Boolean,
  state: DeliveryState
})

export type DeliveringChangeRequest = typeof DeliveringChangeRequest.Type

/** A Task of the Project with work merged into the branch its Releases tag that no full Release contains yet. */
export const UnreleasedMissionTask = Schema.Struct({
  ...ReleaseTask.fields,
  milestoneId: Schema.optionalKey(Schema.String),
  /** Its merged ChangeRequests into that branch that no full Release contains. */
  changeRequests: Schema.Array(MissionChangeRequest)
})

export type UnreleasedMissionTask = typeof UnreleasedMissionTask.Type

/** A tag a Release published at a revision, as Kitman recorded it. */
export const PublishedRelease = Schema.Struct({ runId: Schema.String, tag: Schema.String, revision: Schema.String })

export type PublishedRelease = typeof PublishedRelease.Type

/** The latest Release Run of the Project in a repository, and how it ended. */
export const MissionReleaseRun = Schema.Struct({
  runId: Schema.String,
  /** The Run's status, such as `running`, `completed` or `failed`. */
  status: Schema.String,
  /** The Release's own Output status once it ended, such as `deployed` or `deploy_failed`. */
  outcome: Schema.optionalKey(Schema.String),
  /** Whether it ended without publishing or deploying what it set out to. */
  failed: Schema.Boolean,
  /** `project` for one that cuts the Project's version, even as its last Milestone's close; `milestone` for a candidate. */
  kind: Schema.Literals(['milestone', ReleaseScopeProjectKind.literal]),
  milestoneId: Schema.optionalKey(Schema.String),
  /** What it, or the Release it continued, published; once failed, Release now deploys this rather than cut another. */
  published: Schema.optionalKey(PublishedRelease),
  createdAt: Timestamp
})

export type MissionReleaseRun = typeof MissionReleaseRun.Type

/** One Input value a Release of the Project takes, and the layer it comes from. */
export const AppliedInputDefault = Schema.Struct({
  field: Schema.String,
  value: Schema.Json,
  layer: Schema.Literals(InputSourceLayers),
  /** The When Clause it is set for; absent for one set for every Run of the Loop. */
  when: Schema.optionalKey(Schema.String)
})

export type AppliedInputDefault = typeof AppliedInputDefault.Type

/** The Input Defaults a Release Run of the Project takes when one of Release's When Clauses starts it. */
export const ReleaseWhenDefaults = Schema.Struct({
  when: Schema.String,
  defaults: Schema.Array(AppliedInputDefault)
})

export type ReleaseWhenDefaults = typeof ReleaseWhenDefaults.Type

/** An integration branch a plan Run of the Mission made, whose work has not merged into the branch it came from yet. */
export const MissionIntegrationBranch = Schema.Struct({
  branch: Schema.String,
  baseBranch: Schema.String,
  /** The base's head it was made from; absent when the Run kept a branch it made before Kitman recorded it. */
  baseRevision: Schema.optionalKey(Schema.String),
  runId: Schema.String,
  /** The key of the Task the Run plans; absent when it plans none. */
  taskKey: Schema.optionalKey(Schema.String)
})

export type MissionIntegrationBranch = typeof MissionIntegrationBranch.Type

/**
 * How a branch Kitman keeps up to date stands: `level` since its last sync, `due` when its next is, `syncing` in a Run,
 * `asks` while that Run asks a person what it could not settle, `left` once a person took it on, `failed` when the sync
 * did not start or finish, which Kitman tries again.
 */
export const BranchSyncState = Schema.Literals(['level', 'due', 'syncing', 'asks', 'left', 'failed'])

export type BranchSyncState = typeof BranchSyncState.Type

/** A Mission's, Milestone's or epic's own branch, which Kitman takes the branch it is made from into. */
export const MissionBranchSync = Schema.Struct({
  branch: Schema.String,
  baseBranch: Schema.String,
  state: BranchSyncState,
  /** When it last had all of the base's work. */
  syncedAt: Schema.optionalKey(Timestamp),
  /** The Run that syncs it, or last did. */
  runId: Schema.optionalKey(Schema.String),
  /** Why it is not up to date. */
  reason: Schema.optionalKey(Schema.String)
})

export type MissionBranchSync = typeof MissionBranchSync.Type

/** Where a Project's work is in one repository, what waits to be released from it, and what it released. */
export const MissionRepository = Schema.Struct({
  repoBindingId: Schema.String,
  /** The repository's `owner/name` on its forge. */
  repository: Schema.String,
  defaultBranch: Schema.String,
  /** The Project's own target branch; null when its work merges into the default branch. */
  targetBranch: Schema.NullOr(Schema.String),
  /** The branch its Releases tag: its target branch, else the default branch. */
  branch: Schema.String,
  /** The open ChangeRequest that delivers the target branch into the default branch; absent when none does. */
  delivering: Schema.optionalKey(DeliveringChangeRequest),
  /** The integration branches the Mission's plans build on here and have not delivered, oldest first. */
  integrationBranches: Schema.optionalKey(Schema.Array(MissionIntegrationBranch)),
  /** The Mission's, its Milestones' and its open epics' own branches here, and how up to date Kitman keeps them. */
  branchSyncs: Schema.optionalKey(Schema.Array(MissionBranchSync)),
  /** The Project's Tasks merged into `branch` and in no full Release yet, by key. */
  unreleased: Schema.Array(UnreleasedMissionTask),
  /** The Releases of the repository that contain the Project's work or that its Release Runs cut, newest first. */
  releases: Schema.Array(Release),
  /** Whether it has older Releases than are listed. */
  releasesTruncated: Schema.Boolean,
  latestRun: Schema.optionalKey(MissionReleaseRun),
  /** The Team whose Loops its Releases run in; absent while none of its Tasks names one there. */
  teamId: Schema.optionalKey(Schema.String),
  /** For each When Clause on `release.due` of the Team's release-role Loop, the Input Defaults its Runs take there. */
  inputDefaults: Schema.Array(ReleaseWhenDefaults),
  /** Why the Project's close starts no release-role Loop here, as when it would start more than one. */
  releaseRefused: Schema.optionalKey(Schema.String)
})

export type MissionRepository = typeof MissionRepository.Type

/** A Project's repositories the reader may read, by name. */
export const MissionDelivery = Schema.Struct({ repositories: Schema.Array(MissionRepository) })

export type MissionDelivery = typeof MissionDelivery.Type

/** Which of Release's When Clauses Release now acts as: a Milestone's close, or with none the Project's. */
export const MissionReleaseRequest = Schema.Struct({
  milestoneId: Schema.optionalKey(Schema.String),
  /** Releases only this repository; every repository with merged work when left out. */
  repoBindingId: Schema.optionalKey(Schema.String),
  /** The When Clause, by name, where more than one of Release's applies. */
  when: Schema.optionalKey(Schema.String),
  /** Says what it would release, and starts nothing. */
  preview: Schema.optionalKey(Schema.Boolean),
  /** The `plan` a preview returned: it starts only that plan, and refuses one that changed since. */
  confirm: Schema.optionalKey(Schema.String)
})

export type MissionReleaseRequest = typeof MissionReleaseRequest.Type

/** What Release now does in one repository: what it tags, lands and deploys, and the Run it started. */
export const MissionReleasePlan = Schema.Struct({
  repoBindingId: Schema.String,
  repository: Schema.String,
  teamId: Schema.optionalKey(Schema.String),
  kind: Schema.Literals(['milestone', ReleaseScopeProjectKind.literal]),
  milestoneId: Schema.optionalKey(Schema.String),
  milestoneName: Schema.optionalKey(Schema.String),
  /** The When Clause of Release it acts as. */
  when: Schema.optionalKey(Schema.String),
  /** Release's When Clauses this close matches and its Team has on; it needs `when` to pick one of several. */
  whenClauses: Schema.Array(Schema.String),
  /** The branch it gates and tags, and the one that branch delivers into. */
  branch: Schema.String,
  base: Schema.optionalKey(Schema.String),
  /** The Project's planned version; absent when it has none. */
  version: Schema.optionalKey(Schema.String),
  /** Whether it cuts the next release candidate of `version` rather than `version` itself. */
  candidate: Schema.Boolean,
  /** The tag its Input names, which it releases over any version. */
  tag: Schema.optionalKey(Schema.String),
  /** The Version Scheme its Input names; `auto` when absent. */
  scheme: Schema.optionalKey(Schema.String),
  /** The ChangeRequest its Input has it merge before it tags the merge; absent when it tags the branch's head. */
  merges: Schema.optionalKey(Schema.String),
  /** The failed Release whose published tag it deploys, publishing and cutting nothing. */
  continues: Schema.optionalKey(PublishedRelease),
  /** The Tasks with merges recorded on `branch` that it ships. */
  tasks: Schema.Array(ReleaseTask),
  /** The Deploy Target it deploys to; absent when its Input says `deploy: false`. */
  deployTarget: Schema.optionalKey(Schema.String),
  /** The Input the Run starts with, after the When Clause's Input Defaults, and each field's layer. */
  input: Schema.Record(Schema.String, Schema.Json),
  inputSources: Schema.Array(InputSource),
  /** The Run it started. */
  runId: Schema.optionalKey(Schema.String),
  /** Why it starts nothing here. */
  blocked: Schema.optionalKey(Schema.String)
})

export type MissionReleasePlan = typeof MissionReleasePlan.Type

export const MissionReleaseResult = Schema.Struct({
  preview: Schema.Boolean,
  /** What identifies this plan: confirm it to start exactly this. */
  plan: Schema.String,
  repositories: Schema.Array(MissionReleasePlan)
})

export type MissionReleaseResult = typeof MissionReleaseResult.Type

/** Version Schemes that take the version from the Project's planned version. */
const missionVersionSchemes: readonly (string | undefined)[] = [undefined, 'auto', 'mission-version']

/** What a Release plan tags, in words: the published tag it deploys, its Input's tag, or its Version Scheme's. */
export const releasePlanTagWords = (
  plan: Pick<MissionReleasePlan, 'continues' | 'version' | 'candidate' | 'tag' | 'scheme'>
) => {
  if (plan.continues !== undefined)
    return `nothing new: ${plan.continues.tag}, published at ${plan.continues.revision.slice(0, 12)} by the Release that failed, is deployed again`

  if (plan.tag !== undefined) return plan.tag

  if (plan.version === undefined || !missionVersionSchemes.includes(plan.scheme))
    return `the version the ${plan.scheme ?? 'auto'} Version Scheme gives`

  return plan.candidate ? `the next release candidate of ${plan.version}` : plan.version
}

/** What a Release plan lands, in words: the Tasks merged into its branch that it ships, and any merge it makes. */
export const releasePlanShipWords = (plan: Pick<MissionReleasePlan, 'merges' | 'tasks' | 'branch' | 'continues'>) => {
  const shipped = plan.tasks.length === 0 ? 'no Task yet' : plan.tasks.map(task => task.key).join(', ')

  if (plan.continues !== undefined) return `Ships what ${plan.continues.tag} holds`

  return plan.merges === undefined
    ? `Merges nothing; ships ${shipped}, already merged into ${plan.branch}`
    : `Merges ChangeRequest ${plan.merges} into ${plan.branch}, then ships ${shipped}`
}

/** Where a Project's work in one repository merges, in words, and what delivers it on. */
export const missionBranchWords = (
  repository: Pick<MissionRepository, 'targetBranch' | 'branch' | 'defaultBranch' | 'delivering'>
) => {
  if (repository.targetBranch === null || repository.targetBranch === repository.defaultBranch)
    return `Its work merges into ${repository.branch}, the default branch, so nothing needs to deliver it.`

  return repository.delivering === undefined
    ? `Its work merges into ${repository.targetBranch}; no open ChangeRequest delivers it into ${repository.defaultBranch}.`
    : `Its work merges into ${repository.targetBranch}, delivered into ${repository.defaultBranch} by`
}

const branchSyncStateWords = {
  level: sync => `has the recent work of ${sync.baseBranch}`,
  due: sync => `takes ${sync.baseBranch} in before more work starts from it`,
  syncing: sync => `is taking ${sync.baseBranch} in; work that starts from it waits`,
  asks: sync => `could not take ${sync.baseBranch} in, and asks a person; work that starts from it waits`,
  left: sync => `waits for a person to merge ${sync.baseBranch} into it, as does work that starts from it`,
  failed: sync => `could not take ${sync.baseBranch} in yet, and tries again; work that starts from it waits`
} as const satisfies { readonly [state in BranchSyncState]: (sync: MissionBranchSync) => string }

/** How up to date a branch is, in words that follow its name. */
export const branchSyncWords = (sync: MissionBranchSync) =>
  `${branchSyncStateWords[sync.state](sync)}${sync.reason === undefined ? '' : `: ${sync.reason}`}`

/** What a Release plan deploys, in words. */
export const releasePlanDeployWords = (plan: Pick<MissionReleasePlan, 'deployTarget'>) =>
  plan.deployTarget === undefined ? 'deploys nothing: its Input says deploy: false' : `deploys to ${plan.deployTarget}`
