/** The code Kitman refuses a Question with when its Step was told to ask nobody. */
export const needsDecisionCode = 'needs_decision'

const prefix = 'NeedsDecision: '

/** Why a Step that may ask nobody failed: the decision it would have asked. */
export const needsDecisionReason = (decision: string) => `${prefix}${decision}`

/** The decision a Step's failure reason names, when it failed for needing one. */
export const decisionNeeded = (reason: string) => (reason.startsWith(prefix) ? reason.slice(prefix.length) : undefined)

/** Whether a Step may ask anyone: `refuse` refuses every Question it asks before any is stored. */
export type QuestionsPolicy = 'refuse'
