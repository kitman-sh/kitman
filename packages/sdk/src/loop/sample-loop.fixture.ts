import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Activity } from 'effect/workflow'
import { agent, artifact, ask, call, changeRequest, defineLoop, note, verify, waitFor, writeBack } from './index'

const reviewer = agent('reviewer')

const implementer = agent('implementer')

export const reviewLoop = defineLoop({
  id: 'sample-review',
  title: 'Sample review',
  input: Schema.Struct({ branch: Schema.String }),
  output: Schema.Struct({ approved: Schema.Boolean }),
  agents: { reviewer: 'reviewer' },
  checkout: 'read',
  capabilities: ['agent_work'],
  run: ({ branch }) =>
    reviewer('review', {
      prompt: `Review ${branch}`,
      output: Schema.Struct({ approved: Schema.Boolean })
    })
})

const Built = Schema.Struct({ branch: Schema.String, revision: Schema.String, summary: Schema.String })

/** Uses every Step and host Activity, plus an Activity of its own. */
export const sampleLoop = defineLoop({
  id: 'sample',
  title: 'Sample',
  input: Schema.Struct({ ticket: Schema.String }),
  output: Schema.Struct({ changeRequestUrl: Schema.String, approved: Schema.Boolean, startedAt: Schema.Finite }),
  outcome: 'feature',
  agents: { implementer: 'implementer' },
  checkout: 'write',
  when: [{ event: 'tracker.issue.labelled', filter: { label: 'agent' }, input: { ticket: 'issue.key' } }],
  offers: [{ id: 'code-quality', title: 'Run Code Quality', loop: 'code-quality' }],
  capabilities: ['agent_work', 'ask', 'call', 'verify', 'change_request', 'write_back'],
  run: ({ ticket }) =>
    Effect.gen(function* () {
      const startedAt = yield* Activity.make({
        name: 'started-at',
        success: Schema.Finite,
        execute: Clock.currentTimeMillis
      })

      yield* note('start', { text: `Building ${ticket}` })

      const scope = yield* ask('scope', {
        prompt: 'How much?',
        options: [{ value: 'small', description: 'The ticket alone' }, 'full'],
        recommended: 'small',
        recommendationReason: 'A small scope keeps the Build reviewable.'
      })

      const built = yield* implementer(`build:${ticket}`, {
        prompt: `Build ${ticket}, ${scope} scope`,
        output: Built
      })

      yield* artifact('summary', { kind: 'summary', title: 'Summary', text: built.summary })
      yield* verify('verify', { revision: built.revision })
      const review = yield* call('review', reviewLoop, { branch: built.branch })

      yield* waitFor('pipeline', {
        event: 'forge.pipeline.finished',
        filter: { branch: built.branch },
        timeout: '1 hour'
      })

      const opened = yield* changeRequest('open', { title: ticket, body: built.summary })
      yield* writeBack('status', { milestone: 'change_request_opened', changeRequestUrl: opened.url })

      return { changeRequestUrl: opened.url, approved: review.approved, startedAt }
    })
})

export const sampleScript = {
  input: { ticket: 'KIT-1' },
  answers: { scope: 'small' },
  outputs: { 'build:KIT-1': { branch: 'kit-1', revision: 'abc123', summary: 'Built it' } },
  children: { review: { approved: true } },
  events: { pipeline: { type: 'forge.pipeline.finished', payload: { branch: 'kit-1', status: 'success' } } }
}
