import { hostSteps } from './activities'
import type { LoopCapability } from './define'

/** The capabilities of the Steps the SDK lends besides its host Steps. */
const lentCapabilities: readonly LoopCapability[] = [
  'agent_work',
  'ask',
  'call',
  'verify',
  'run_command',
  'measure',
  'claim',
  'surfaces'
]

/** What a Loop's program may ask Kitman for: the lent Steps' capabilities and each host Step's. */
export const LoopCapabilities: readonly LoopCapability[] = [
  ...new Set([
    ...lentCapabilities,
    ...hostSteps.flatMap(step => (step.capability === undefined ? [] : [step.capability]))
  ])
]
