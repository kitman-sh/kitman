import * as Schema from 'effect/Schema'
import {
  ReleaseFallbackNoProjectReason,
  ReleaseScopeProjectFields,
  ReleaseScopeProjectKind,
  ReleaseTriggerProjectValue,
  SettingLayerProjectValue
} from './mission-persisted-values'

/**
 * When Release runs. `merge`: after each merge. `milestone`: once a Milestone's Tasks are all done, and once more when
 * the Project's are. `project`: once the Project's Tasks are all done. A Task in no Project releases on merge under
 * either, as nothing can close. `drain`: once for the merges that wait, when no Run is landing work on the default
 * branch any more, or when the first of them has waited its longest. `manual`: never by itself, only when a person, a
 * Schedule or a Loop starts it. The version is the Release's Version Scheme's to pick.
 */
export const ReleaseTrigger = Schema.Literals([
  'merge',
  'milestone',
  ReleaseTriggerProjectValue.literal,
  'drain',
  'manual'
])

export type ReleaseTrigger = (typeof ReleaseTrigger)['Type']

/** Where a Run's release trigger came from, most specific first. */
export const ReleaseTriggerLayer = Schema.Literals(['run', SettingLayerProjectValue.literal, 'team', 'workspace'])

export type ReleaseTriggerLayer = (typeof ReleaseTriggerLayer)['Type']

/** Why a Run releases on merge under a trigger that waits for a Milestone or Project: its Task is in no Project. */
export const ReleaseFallback = Schema.Struct({
  trigger: Schema.Literal('merge'),
  reason: ReleaseFallbackNoProjectReason
})

export type ReleaseFallback = (typeof ReleaseFallback)['Type']

/** The release trigger a Run used, the layer it came from, and why it released on merge instead when it did. */
export const ResolvedReleaseTrigger = Schema.Struct({
  trigger: ReleaseTrigger,
  layer: ReleaseTriggerLayer,
  fallback: Schema.optionalKey(ReleaseFallback)
})

export type ResolvedReleaseTrigger = (typeof ResolvedReleaseTrigger)['Type']

/** When the Run releases: its fallback's trigger when it has one, else the trigger that was set. */
export const releasesOn = (resolved: ResolvedReleaseTrigger): ReleaseTrigger =>
  resolved.fallback?.trigger ?? resolved.trigger

/**
 * A Task in no Project releases on merge under a `milestone` or `project` trigger, as nothing can close; a Run's own
 * trigger is kept as it is.
 */
export const withMissionFallback = (resolved: ResolvedReleaseTrigger, inMission: boolean): ResolvedReleaseTrigger =>
  inMission ||
  resolved.layer === 'run' ||
  (resolved.trigger !== 'milestone' && resolved.trigger !== ReleaseTriggerProjectValue.literal)
    ? resolved
    : { ...resolved, fallback: { trigger: 'merge', reason: ReleaseFallbackNoProjectReason.literal } }

/** The Workspace's trigger before anyone sets one: Release runs after each merge, as it did before triggers. */
export const defaultReleaseTrigger: ReleaseTrigger = 'merge'

/** Each layer's own setting; unset or null inherits from the next. */
export type ReleaseTriggerLayers = { readonly [layer in ReleaseTriggerLayer]?: ReleaseTrigger | null | undefined }

/** The most specific layer that sets a trigger wins; the Workspace's default stands behind them all. */
export const resolveReleaseTrigger = (layers: ReleaseTriggerLayers): ResolvedReleaseTrigger => {
  for (const layer of ReleaseTriggerLayer.literals) {
    const trigger = layers[layer]

    if (trigger !== undefined && trigger !== null) return { trigger, layer }
  }

  return { trigger: defaultReleaseTrigger, layer: 'workspace' }
}

/** How long a merge waits at most under `drain` when the layer that sets it gives no time of its own. */
export const defaultDrainMaxWaitMinutes = 120

/** A `drain` trigger's longest wait: from a minute to a week. */
export const DrainMaxWaitMinutes = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 7 * 24 * 60 }))

/** A layer's own setting beside what it resolves to. */
export const ReleaseTriggerSetting = Schema.Struct({
  /** The layer's own value; null inherits. The Workspace's is never null. */
  trigger: Schema.NullOr(ReleaseTrigger),
  /** What a Run on this layer uses when nothing more specific sets one; left out for a Project, whose Team varies. */
  resolved: Schema.optionalKey(ResolvedReleaseTrigger),
  /** Under `drain`, its own or the one it inherits: how long a merge waits at most for its Release. */
  maxWaitMinutes: Schema.optionalKey(DrainMaxWaitMinutes)
})

export type ReleaseTriggerSetting = (typeof ReleaseTriggerSetting)['Type']

export const ReleaseTriggerUpdate = Schema.Struct({
  /** null inherits from the next layer; for the Workspace, it goes back to releasing on each merge. */
  trigger: Schema.NullOr(ReleaseTrigger),
  /** With `drain` only: how long a merge waits at most for its Release; two hours when left out. */
  maxWaitMinutes: Schema.optionalKey(DrainMaxWaitMinutes)
}).check(
  Schema.makeFilter(
    ({ trigger, maxWaitMinutes }: { readonly trigger: ReleaseTrigger | null; readonly maxWaitMinutes?: number }) =>
      maxWaitMinutes === undefined || trigger === 'drain' || 'maxWaitMinutes is for the drain trigger'
  )
)

export type ReleaseTriggerUpdate = (typeof ReleaseTriggerUpdate)['Type']

const leadingFullSemver = /^(v?\d+\.\d+\.\d+)(?![\w.+]|-\w)/

/** The full semver version a Project's planned version, or a name before the mission-version migration, starts with. */
export const releaseVersion = (missionName: string): string | undefined =>
  leadingFullSemver.exec(missionName.trim())?.[1]

type DoneCategory = 'completed' | 'canceled' | 'duplicate'

const doneCategories: readonly string[] = ['completed', 'canceled', 'duplicate'] satisfies readonly DoneCategory[]

/**
 * Whether Tasks in these state categories leave their Milestone or Project done: canceled and duplicate Tasks do not
 * hold it open, but one of them must have completed for there to be anything to ship.
 */
export const closesScope = (categories: readonly string[]) =>
  categories.includes('completed') && categories.every(category => doneCategories.includes(category))

/**
 * The Event Kitman records when a Milestone or Project closes under its release trigger, or, with `drain: true`, when
 * the merges waiting under `drain` are due; Release starts on it.
 */
export const releaseDueEvent = 'release.due'

/**
 * What closed: the Release Run's record of what triggered it and the Tasks it ships. Names are left out, and Tasks too,
 * that someone who can see the Run may not see.
 */
export const ReleaseScope = Schema.Struct({
  kind: Schema.Literals(['milestone', ReleaseScopeProjectKind.literal]),
  ...ReleaseScopeProjectFields,
  /** The Project's planned version, which the mission-version Version Scheme releases; left out when it has none. */
  plannedVersion: Schema.optionalKey(Schema.String),
  milestoneId: Schema.optionalKey(Schema.String),
  milestoneName: Schema.optionalKey(Schema.String),
  /** The completed Tasks it ships, by key. */
  tasks: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      key: Schema.String,
      title: Schema.String,
      /** Its Outcome, such as `feature` or `bug`, as its Task Type says. */
      outcome: Schema.optionalKey(Schema.String),
      labels: Schema.optionalKey(Schema.Array(Schema.String))
    })
  )
})

export type ReleaseScope = (typeof ReleaseScope)['Type']

/**
 * What a Release shipped, by id only, for its Output and Artifacts, whose readers are not checked against the
 * Project or the Tasks' Teams; the Run's header names them to whoever may see them.
 */
export const ShippedScope = Schema.Struct({
  kind: Schema.Literals(['milestone', ReleaseScopeProjectKind.literal]),
  missionId: ReleaseScopeProjectFields.missionId,
  milestoneId: Schema.optionalKey(Schema.String),
  taskIds: Schema.Array(Schema.String)
})

export type ShippedScope = (typeof ShippedScope)['Type']

export const shippedScope = (scope: ReleaseScope): ShippedScope => ({
  kind: scope.kind,
  missionId: scope.missionId,
  ...(scope.milestoneId === undefined ? undefined : { milestoneId: scope.milestoneId }),
  taskIds: scope.tasks.map(task => task.id)
})
