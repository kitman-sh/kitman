import { step, WorkDomain } from '@kitman-sh/sdk/loop'
import * as Schema from 'effect/Schema'
import { implementer } from './agents'
import { taskOf } from './build-schemas'
import { OneSentence } from './text-limits'

const Deliverable = Schema.Struct({
  /** repository_change: files in the repository, such as a research note. answer: only what was found out. */
  deliverable: Schema.Literals(['repository_change', 'answer']),
  reason: OneSentence
})

const deliverablePrompt = (words: string | undefined) =>
  [
    `Say what this investigation has to deliver. It is ${taskOf(words)}`,
    'Only read its title, description, acceptance criteria and comments: change nothing, and do not start investigating.',
    'Answer `repository_change` when it is done only once files in the repository changed, such as a research note, a document or code. Answer `answer` when it only asks a question, which a report outside the repository answers. Give your `reason`.'
  ].join('\n\n')

/** Reads whether an investigation asks for a change to the repository, which Build can land, or only for an answer. */
export const deliverable = step('deliverable', {
  payload: { words: Schema.optional(Schema.String), domain: Schema.optional(WorkDomain) },
  success: Deliverable,
  run: ({ words, domain }) =>
    implementer('read', {
      prompt: deliverablePrompt(words),
      output: Deliverable,
      ...(domain === undefined ? undefined : { domain })
    })
})
