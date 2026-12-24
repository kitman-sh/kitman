import * as Schema from 'effect/Schema'
import { Id } from './common'

/** What waits on a person as a decision: a Question, or a Proposal. */
export const DecisionRef = Schema.Struct({ ref: Schema.Literals(['question', 'proposal']), id: Id })

export type DecisionRef = (typeof DecisionRef)['Type']

/** Whether a decision's asker is writing its next message. */
export const AskerWritingState = Schema.Literals(['started', 'ended'])

export type AskerWritingState = (typeof AskerWritingState)['Type']
