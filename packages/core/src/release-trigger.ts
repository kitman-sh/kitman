import * as Schema from 'effect/Schema'

/**
 * When Release runs. `merge`: after each merge. `milestone`: once a Milestone's Tasks are all done, cutting a release
 * candidate of the Project's version, or the version itself for the Milestone that closes the Project. `project`: once
 * the Project's Tasks are all done, cutting the Project's version.
 */
export const ReleaseTrigger = Schema.Literals(['merge', 'milestone', 'project'])

export type ReleaseTrigger = (typeof ReleaseTrigger)['Type']

/** Where a Run's release trigger came from, most specific first. */
export const ReleaseTriggerLayer = Schema.Literals(['run', 'project', 'team', 'workspace'])

export type ReleaseTriggerLayer = (typeof ReleaseTriggerLayer)['Type']

/** The release trigger a Run used, and the layer it came from. */
export const ResolvedReleaseTrigger = Schema.Struct({ trigger: ReleaseTrigger, layer: ReleaseTriggerLayer })

export type ResolvedReleaseTrigger = (typeof ResolvedReleaseTrigger)['Type']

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

/** A layer's own setting beside what it resolves to. */
export const ReleaseTriggerSetting = Schema.Struct({
  /** The layer's own value; null inherits. The Workspace's is never null. */
  trigger: Schema.NullOr(ReleaseTrigger),
  /** What a Run on this layer uses when nothing more specific sets one; left out for a Project, whose Team varies. */
  resolved: Schema.optionalKey(ResolvedReleaseTrigger)
})

export type ReleaseTriggerSetting = (typeof ReleaseTriggerSetting)['Type']

export const ReleaseTriggerUpdate = Schema.Struct({
  /** null inherits from the next layer; for the Workspace, it goes back to releasing on each merge. */
  trigger: Schema.NullOr(ReleaseTrigger)
})

export type ReleaseTriggerUpdate = (typeof ReleaseTriggerUpdate)['Type']

const leadingFullSemver = /^(v?\d+\.\d+\.\d+)(?![\w.+]|-\w)/

/**
 * The version a Project named by its full semver version, alone or before a title, releases, as a release candidate
 * of it until its last Milestone closes; undefined when its name does not start with one, leaving the version to the
 * release.
 */
export const releaseVersion = (projectName: string): string | undefined =>
  leadingFullSemver.exec(projectName.trim())?.[1]

type DoneCategory = 'completed' | 'canceled' | 'duplicate'

const doneCategories: readonly string[] = ['completed', 'canceled', 'duplicate'] satisfies readonly DoneCategory[]

/**
 * Whether Tasks in these state categories leave their Milestone or Project done: canceled and duplicate Tasks do not
 * hold it open, but one of them must have completed for there to be anything to ship.
 */
export const closesScope = (categories: readonly string[]) =>
  categories.includes('completed') && categories.every(category => doneCategories.includes(category))

/** The Event Kitman records when a Milestone or Project closes under its release trigger; Release starts on it. */
export const releaseDueEvent = 'release.due'

/**
 * What closed: the Release Run's record of what triggered it and the Tasks it ships. Names are left out, and Tasks too,
 * that someone who can see the Run may not see.
 */
export const ReleaseScope = Schema.Struct({
  kind: Schema.Literals(['milestone', 'project']),
  projectId: Schema.String,
  projectName: Schema.optionalKey(Schema.String),
  milestoneId: Schema.optionalKey(Schema.String),
  milestoneName: Schema.optionalKey(Schema.String),
  /** The completed Tasks it ships, by key. */
  tasks: Schema.Array(Schema.Struct({ id: Schema.String, key: Schema.String, title: Schema.String }))
})

export type ReleaseScope = (typeof ReleaseScope)['Type']

/**
 * What a Release shipped, by id only, for its Output and Artifacts, whose readers are not checked against the
 * Project or the Tasks' Teams; the Run's header names them to whoever may see them.
 */
export const ShippedScope = Schema.Struct({
  kind: Schema.Literals(['milestone', 'project']),
  projectId: Schema.String,
  milestoneId: Schema.optionalKey(Schema.String),
  taskIds: Schema.Array(Schema.String)
})

export type ShippedScope = (typeof ShippedScope)['Type']

export const shippedScope = (scope: ReleaseScope): ShippedScope => ({
  kind: scope.kind,
  projectId: scope.projectId,
  ...(scope.milestoneId === undefined ? undefined : { milestoneId: scope.milestoneId }),
  taskIds: scope.tasks.map(task => task.id)
})
