import * as Schema from 'effect/Schema'
import { SettingLayerProjectValue } from './mission-persisted-values'

/**
 * Where delivery lands. `default_branch`: each Task's ChangeRequest targets its Project's target branch, else the
 * repository's default branch; a Run's own `default_branch` targets the default branch, as for a hotfix.
 * `epic_branch`: a sub-task's ChangeRequest targets its epic's branch, and only the epic's ChangeRequest goes to the
 * default branch, once every sub-task is done.
 */
export const DeliveryTarget = Schema.Literals(['default_branch', 'epic_branch'])

export type DeliveryTarget = (typeof DeliveryTarget)['Type']

/** Where a Run's delivery target came from, most specific first. */
export const DeliveryTargetLayer = Schema.Literals(['run', SettingLayerProjectValue.literal, 'team', 'workspace'])

export type DeliveryTargetLayer = (typeof DeliveryTargetLayer)['Type']

/** The delivery target a Run used, and the layer it came from. */
export const ResolvedDeliveryTarget = Schema.Struct({ target: DeliveryTarget, layer: DeliveryTargetLayer })

export type ResolvedDeliveryTarget = (typeof ResolvedDeliveryTarget)['Type']

/** The Workspace's target before anyone sets one: every Task lands on the default branch. */
export const defaultDeliveryTarget: DeliveryTarget = 'default_branch'

/** Each layer's own setting; unset or null inherits from the next. */
export type DeliveryTargetLayers = { readonly [layer in DeliveryTargetLayer]?: DeliveryTarget | null | undefined }

/** The most specific layer that sets a target wins; the Workspace's default stands behind them all. */
export const resolveDeliveryTarget = (layers: DeliveryTargetLayers): ResolvedDeliveryTarget => {
  for (const layer of DeliveryTargetLayer.literals) {
    const target = layers[layer]

    if (target !== undefined && target !== null) return { target, layer }
  }

  return { target: defaultDeliveryTarget, layer: 'workspace' }
}

/** A layer's own setting beside what it resolves to. */
export const DeliveryTargetSetting = Schema.Struct({
  /** The layer's own value; null inherits. The Workspace's is never null. */
  target: Schema.NullOr(DeliveryTarget),
  /** What a Run on this layer uses when nothing more specific sets one; left out for a Project, whose Team varies. */
  resolved: Schema.optionalKey(ResolvedDeliveryTarget)
})

export type DeliveryTargetSetting = (typeof DeliveryTargetSetting)['Type']

export const DeliveryTargetUpdate = Schema.Struct({
  /** null inherits from the next layer; for the Workspace, it goes back to landing on the default branch. */
  target: Schema.NullOr(DeliveryTarget)
})

export type DeliveryTargetUpdate = (typeof DeliveryTargetUpdate)['Type']

/** The epic a Run's Task delivers through under epic delivery, as Kitman gives it to the Run. */
export const EpicDelivery = Schema.Struct({
  taskId: Schema.String,
  key: Schema.String,
  /** The epic's branch, from its Team's epic branch template. */
  branch: Schema.String,
  /** The repository's default branch, which the epic's own ChangeRequest targets. */
  defaultBranch: Schema.String,
  /** Whether every sub-task of the epic is done: completed, canceled or duplicate, with one completed. */
  subTasksDone: Schema.Boolean,
  /** Whether the epic itself is done, as it is once its ChangeRequest to the default branch merges. */
  done: Schema.Boolean,
  /** Whether the Run's own Task is the epic, rather than one of its sub-tasks. */
  own: Schema.optional(Schema.Boolean)
})

export type EpicDelivery = (typeof EpicDelivery)['Type']

/** A Team's branch templates. */
export type BranchTemplates = {
  readonly standard: string
  readonly epic: string
  readonly isolatedChild: string
}

/** Fills a branch template's `{taskKey}` and `{epicTaskKey}`. */
export const renderBranchTemplate = (
  template: string,
  keys: { readonly taskKey?: string | undefined; readonly epicTaskKey?: string | undefined }
) =>
  template
    .replaceAll('{taskKey}', keys.taskKey ?? '')
    .replaceAll('{epicTaskKey}', keys.epicTaskKey ?? keys.taskKey ?? '')

/** Where a write Run on a Task works and what it targets: `base` is left out for the default branch. */
export type DeliveryBranches = { readonly branch: string; readonly base?: string | undefined }

/**
 * A Task's branches. Under epic delivery a sub-task works on the isolated child branch from its epic's branch, an
 * epic's own Build works on the standard branch from the epic branch, and the epic's landing Run works on the epic
 * branch itself. Anything else, and every Task under default delivery, works on the standard branch from the default.
 */
export const deliveryBranches = (
  templates: BranchTemplates,
  target: DeliveryTarget,
  task: { readonly key: string; readonly epicKey?: string | undefined; readonly landsEpic?: boolean | undefined }
): DeliveryBranches => {
  const standard = renderBranchTemplate(templates.standard, { taskKey: task.key })

  if (target !== 'epic_branch' || task.epicKey === undefined) return { branch: standard }

  const epic = renderBranchTemplate(templates.epic, { epicTaskKey: task.epicKey })

  if (task.landsEpic === true) return { branch: epic }

  if (task.epicKey === task.key) return { branch: standard === epic ? `${standard}-work` : standard, base: epic }

  return {
    branch: renderBranchTemplate(templates.isolatedChild, { epicTaskKey: task.epicKey, taskKey: task.key }),
    base: epic
  }
}
