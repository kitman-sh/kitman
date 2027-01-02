import type { LoopOutline } from '@kitman/core/loop-outline'
import * as activities from '../../loop/activities'

/** Where a lent Step's call names it, and which argument's `agent` option, if any, names its agent. */
export type LentStep = { readonly name: number; readonly agent?: number }

const named: LentStep = { name: 0 }

/** A host Step's function is exported under its id; Steps sharing one, as `changeRequest`'s do, export it once. */
const hostStepFunctions = activities.hostSteps.map(step => step.id).filter(id => id in activities)

/**
 * The Steps Kitman lends, by the name `@kitman-sh/sdk/loop` exports them under; `lent.test.ts` checks it against every
 * export that takes a Step.
 */
export const lentSteps = new Map<string, LentStep>(
  Object.entries({
    agentWorkAs: { name: 1, agent: 2 },
    syncBase: { name: 0, agent: 1 },
    syncBaseCleanly: { name: 0, agent: 1 },
    applyChange: { name: 0, agent: 1 },
    converse: { name: 0, agent: 1 },
    ask: named,
    action: named,
    waitFor: named,
    nextEvents: named,
    childRetried: named,
    childRetryDropped: named,
    verify: named,
    ...Object.fromEntries(hostStepFunctions.map(id => [id, named])),
    pipelineMoved: named,
    claim: named,
    letGo: named,
    runDeploy: named,
    measure: named,
    resolveRevisions: named,
    versions: named,
    command: named,
    compare: named,
    surfaces: named,
    changedSurfaces: named,
    deletedFiles: named,
    capture: named,
    captureBaseline: named,
    profileChange: named,
    releaseBuild: named,
    buildTrain: named
  })
)

/** The SDK's other exports the reader reads: Child Runs, defining Steps and Loops, agents and alternatives. */
export const sdkForms = {
  call: 'call',
  step: 'step',
  agent: 'agent',
  first: 'first',
  phase: 'phase',
  defineLoop: 'defineLoop',
  defineKit: 'defineKit'
} as const

export const isSdk = (specifier: string) => specifier === '@kitman-sh/sdk' || specifier.startsWith('@kitman-sh/sdk/')

/** A Step the SDK defines with `step`: the names its `step` call gives it, and its own outline. */
export type SdkStep = { readonly names: readonly string[]; readonly outline: LoopOutline }
