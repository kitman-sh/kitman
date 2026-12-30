import * as Schema from 'effect/Schema'
import { SettingLayerProjectValue } from './mission-persisted-values'

/** Whether `name` is a branch name git accepts as a ref, as `git check-ref-format --branch` does. */
export const isBranchName = (name: string) =>
  name.length > 0 &&
  name.length <= 240 &&
  !name.startsWith('-') &&
  !name.startsWith('/') &&
  !name.endsWith('/') &&
  !name.endsWith('.') &&
  !name.endsWith('.lock') &&
  !name.includes('..') &&
  !name.includes('//') &&
  !name.includes('@{') &&
  name !== '@' &&
  !name.split('/').some(part => part.startsWith('.') || part.endsWith('.lock')) &&
  !name.split('').some(char => char <= ' ' || char === '\u007F' || '~^:?*[\\'.includes(char))

/** The branch a Project's, Milestone's or Task's work merges into, in each repository its Tasks work in. */
export const TargetBranch = Schema.String.check(
  Schema.makeFilter((name: string) => isBranchName(name) || 'a branch name git accepts, such as release/next')
)

export type TargetBranch = (typeof TargetBranch)['Type']

/** A layer's target branch; null when it names none, and its work merges into the next layer's. */
export const TargetBranchSetting = Schema.Struct({ targetBranch: Schema.NullOr(TargetBranch) })

export type TargetBranchSetting = (typeof TargetBranchSetting)['Type']

/** null clears it; no open ChangeRequest or merged work moves either way. */
export const TargetBranchUpdate = TargetBranchSetting

export type TargetBranchUpdate = (typeof TargetBranchUpdate)['Type']

/**
 * Where a Run's base branch came from, most specific first: the Input's `branch` (or, for a branch an earlier Run made,
 * that Run's base), the ChangeRequest it continues or reads, its epic's branch under epic delivery, its Task's own
 * target branch, its Milestone's, its Project's, else the repository's default.
 */
export const BaseBranchLayer = Schema.Literals([
  'input',
  'change_request',
  'epic',
  'task',
  'milestone',
  SettingLayerProjectValue.literal,
  'default'
])

export type BaseBranchLayer = (typeof BaseBranchLayer)['Type']

export const baseBranchLayerWords = {
  input: 'the branch the Run was given, or the base of the Run that made it',
  change_request: "the ChangeRequest's target",
  epic: "the epic's branch",
  task: "the Task's own target branch",
  milestone: "the Milestone's target branch",
  [SettingLayerProjectValue.literal]: "the Mission's target branch",
  default: "the repository's default branch"
} as const satisfies { readonly [layer in BaseBranchLayer]: string }

/** The layers that name a target branch, most specific first. */
export const targetLayers = ['task', 'milestone', SettingLayerProjectValue.literal] as const

export type TargetLayer = (typeof targetLayers)[number]

export const isTargetLayer = (layer: string | null | undefined): layer is TargetLayer =>
  targetLayers.some(target => target === layer)

/** The target branch each layer of a Task names; null or absent where it names none. */
export type TargetBranchLayers = { readonly [layer in TargetLayer]?: string | null | undefined }

/** The branch a Task's work merges into: its own, else its Milestone's, else its Project's. */
export const layeredTarget = (layers: TargetBranchLayers) => {
  for (const layer of targetLayers) {
    const branch = layers[layer]

    if (branch !== null && branch !== undefined) return { branch, layer }
  }

  return undefined
}

/**
 * What a layer's branch is made from, the next layer's beneath `above` (every layer when left out), else the default
 * branch, and the branches beneath to make first, the deepest first, each from the one beneath it.
 */
export const madeFrom = (layers: TargetBranchLayers, defaultBranch: string, above?: TargetLayer) => {
  const beneath = targetLayers.slice(above === undefined ? 0 : targetLayers.indexOf(above) + 1)
  const first: { readonly branch: string; readonly from: string }[] = []
  let from = defaultBranch

  for (const layer of [...beneath].reverse()) {
    const branch = layers[layer]

    if (branch === null || branch === undefined || branch === from) continue

    first.push({ branch, from })
    from = branch
  }

  return { from, first }
}

/**
 * The branch a layer's branch delivers into: a Milestone's into its Project's, a Project's into the default branch. A
 * Task's own target branch is a destination, and delivers nowhere.
 */
export const deliversInto = (layers: TargetBranchLayers, defaultBranch: string, layer: TargetLayer) =>
  layer === 'task' ? undefined : madeFrom(layers, defaultBranch, layer).from

/** The Event Kitman records when work merged into a target branch and no open ChangeRequest delivers that branch. */
export const deliveryMissingEvent = 'delivery.missing'

/** The Event Kitman records when the forge says the ChangeRequest that delivers a target branch conflicts. */
export const deliveryConflictedEvent = 'delivery.conflicted'

/** The Events only Kitman records, from what the forge told it; an Event from anywhere else by these names is refused. */
export const deliveryEvents: readonly string[] = [deliveryMissingEvent, deliveryConflictedEvent]

/** The Event Kitman records when a Mission's, Milestone's or epic's branch lacks its base's recent work. */
export const branchBehindEvent = 'branch.behind'

/**
 * Whether the forge says a ChangeRequest conflicts: GitHub's `dirty` merge state, GitLab's `conflict`, or GitLab's
 * conflict bit, which it sets apart from its merge status, so `need_rebase` or `cannot_be_merged` alone may only be behind.
 */
export const forgeReportsConflict = (mergeability: {
  readonly conflicts?: boolean | undefined
  readonly mergeState?: string | undefined
}) => mergeability.conflicts === true || mergeability.mergeState === 'dirty' || mergeability.mergeState === 'conflict'
