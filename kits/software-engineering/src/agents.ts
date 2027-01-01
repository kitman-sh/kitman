import { agent } from '@kitman-sh/sdk/loop'

export const implementer = agent('implementer')

/** The implementer of a plan-reviewed Task's first implementation, at lower effort. */
export const plannedImplementer = agent('planned-implementer')

export const investigator = agent('investigator')

export const reviewer = agent('reviewer')

export const pm = agent('pm')

export const dedupeJudge = agent('dedupe-judge')
