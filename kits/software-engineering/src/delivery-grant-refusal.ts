import { StepFailed } from '@kitman-sh/sdk/loop'

/** Kitman refused a merge, tag or deploy that nobody approved and the Mission's delivery grant does not cover. */
export const isGrantRefusal = (error: unknown): error is StepFailed =>
  error instanceof StepFailed && error.code === 'DeliveryGrantRequired'

/** Exact wording `mission-delivery-grant.ts` emits when a merge carries work outside this Mission. */
const crossMissionMergeReason = 'it also merges work outside this Mission'

/** Kitman refused a merge under the Mission's delivery grant because it brings work outside this Mission. */
export const isCrossMissionMergeRefusal = (error: StepFailed): boolean =>
  error.code === 'DeliveryGrantRequired' && error.reason.includes(crossMissionMergeReason)

/** Copy and recommendation Conductor uses when asking a person about a grant-refused merge. */
export const mergeGrantFallback = (target: string, head: string, refused: StepFailed) =>
  isCrossMissionMergeRefusal(refused)
    ? {
        prompt: `The ChangeRequest is ready to merge into ${target} at ${head}, but this merge brings work outside this Mission: ${refused.reason}\n\nMerge now?`,
        recommended: 'Wait' as const,
        recommendationReason:
          "This merge brings work outside this Mission, so the Mission's delivery grant does not cover it.",
        ready: 'Ready to merge, but this merge brings work outside this Mission; left for a person to merge'
      }
    : {
        prompt: `The ChangeRequest is ready to merge into ${target} at ${head}, but the Mission's delivery grant no longer covers the merge: ${refused.reason}\n\nMerge now?`,
        recommended: 'Merge' as const,
        recommendationReason: 'It passed everything a merge waits for; only the delivery grant is missing.',
        ready: "Ready to merge, but the Mission's delivery grant no longer covers the merge; left for a person to merge"
      }
