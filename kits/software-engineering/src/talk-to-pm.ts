import {
  type ConversationGrant,
  type ConversationPm,
  converse,
  defineLoop,
  type MissionConversation,
  type PmConversationGrounds,
  pmConversationGrounds,
  type VisionConversation
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { PmSubjectMissing } from './pm'

const Input = Schema.Struct({
  visionId: Schema.optional(Schema.String).annotate({ description: 'The Vision whose PM the person talks to.' }),
  missionId: Schema.optional(Schema.String).annotate({ description: 'The Mission whose PM the person talks to.' })
})

const Talked = Schema.Struct({
  summary: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: 'What the conversation decided, and what it wrote to Kitman to carry it out.'
  })
})

const Output = Schema.Struct({
  status: Schema.Literals(['talked', 'ended']).annotate({
    description: 'talked when the session submitted a summary; ended when it ended without one.'
  }),
  summary: Schema.optional(Schema.String).annotate({ description: 'What the conversation decided and wrote.' })
})

/** The Memory writes a conversation may make about its subject: create, propose, edit and deprecate. */
const memoryOperations = ['memories.create', 'memories.propose', 'memories.edit', 'memories.deprecate'] as const

const steerOf = (pm: ConversationPm): readonly ConversationGrant[] =>
  pm.state === 'off' || pm.runId === undefined ? [] : [{ operation: 'runs.steer', subject: { run: pm.runId } }]

/**
 * The writes a conversation about `grounds` may make: Memory about its subject and a steer to the PM that drives it
 * now; for a Vision, also its mission Proposals and asking its PM to shape.
 */
export const conversationGrants = (grounds: PmConversationGrounds): readonly ConversationGrant[] => {
  if (grounds._tag === 'Vision') {
    const vision = { vision: grounds.vision.id }

    return [
      { operation: 'proposals.proposeMission', subject: vision },
      { operation: 'proposals.reviseMission', subject: vision },
      ...memoryOperations.map(operation => ({ operation, subject: vision })),
      { operation: 'visions.pm.shape', subject: vision },
      ...steerOf(grounds.pm)
    ]
  }

  return [
    ...memoryOperations.map(operation => ({ operation, subject: { mission: grounds.mission.id } })),
    ...steerOf(grounds.pm)
  ]
}

const list = <A>(items: readonly A[], none: string, line: (item: A) => string) =>
  items.length === 0 ? none : items.map(line).join('\n')

const memorySection = (memories: PmConversationGrounds['memories']) => [
  '## Standing orders (accepted Memory)',
  list(memories, 'None.', memory => `- ${memory.content} (${memory.id})`)
]

/** Shows a control character as its escape, so stored text keeps to its one line. */
const oneLine = (text: string) =>
  // oxlint-disable-next-line no-control-regex -- matching control characters is the point.
  text.replace(/[\u0000-\u001f\u007f-\u009f]/gu, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)

const failureWords = ({ failure }: ConversationPm['actions'][number]) => {
  const words =
    failure === undefined
      ? ''
      : [failure.runId === undefined ? undefined : `Child Run ${failure.runId}`, failure.summary]
          .filter(part => part !== undefined)
          .join(': ')

  return words === '' ? '' : ` (original failure: ${oneLine(words)})`
}

/** The PM's own words for an action, and its typed fact as the PM recorded it. */
const actionWords = ({ reason, fact }: ConversationPm['actions'][number]) =>
  [reason, fact === undefined ? '' : JSON.stringify(fact)].filter(part => part !== '').join(' ')

const pmOff = (pm: ConversationPm) => pm.state === 'off' || pm.runId === undefined

/** With no `turnOn`, the person cannot see the PM that drives the subject. */
const pmSection = (pm: ConversationPm, whose: string, turnOn: string | undefined) => [
  '## Its PM',
  turnOn === undefined
    ? `Its PM's state is not visible to the person, so there is nothing to steer from here. Offer to write what the person wants it to do as a standing order (Memory about ${whose}), which the PM reads.`
    : pmOff(pm)
      ? `The PM is off: no PM Run drives ${whose}, so there is nothing to steer. Offer to write what the person wants it to do as a standing order (Memory about ${whose}), which the PM reads once it is on, or ${turnOn}.`
      : [
          `The PM is ${pm.state}, as Run ${pm.runId}. Steer it with runs.steer on that Run.`,
          'Its actions, newest first:',
          list(
            pm.actions,
            'None yet.',
            action =>
              `- ${action.at} ${action.kind} ${action.subject.type} ${action.subject.id}: ${actionWords(action)}${failureWords(action)}`
          )
        ].join('\n')
]

const visionPrompt = (grounds: typeof VisionConversation.Type) =>
  [
    `You talk with a person about the Vision ${grounds.vision.name} (${grounds.vision.id}), ${grounds.vision.status}, as its PM.`,
    '## Measures',
    list(
      grounds.measures,
      'It has no measures.',
      measure =>
        `- ${measure.name} (${measure.id}): target ${measure.target} ${measure.unit}, ${measure.direction === 'up' ? 'higher' : 'lower'} is better; latest ${measure.values[0] === undefined ? 'none recorded' : `${measure.values[0].value} at ${measure.values[0].at}`}`
    ),
    ...memorySection(grounds.memories),
    ...pmSection(
      grounds.pm,
      'this Vision',
      `tell them to turn it on with kitman pm on ${grounds.vision.id}, with the --workspace option they started this conversation with, if they gave one`
    ),
    '## Open mission Proposals',
    list(
      grounds.proposals,
      'None.',
      open =>
        `- ${open.mission.name} (${open.proposalId}, revision ${open.revision}, ${open.status}${open.ours ? ', filed by its PM' : ''}): ${open.mission.promise}`
    ),
    '## What you may write',
    'Propose a Mission for this Vision or revise one of its open mission Proposals, write Memory about it, ask its PM to shape, and steer its PM Run when it is on. Kitman refuses any other write with NotGranted.'
  ].join('\n\n')

/** Where the Mission stands under a Vision, and how the person turns on the PM that would drive it. */
const missionPlace = (grounds: typeof MissionConversation.Type) => {
  const served = grounds.vision
  const drives = pmOff(grounds.pm) ? 'whose PM is off' : 'whose PM drives it as a Child Run'

  if (served === undefined)
    return {
      place: 'It is a standalone Mission: it serves no Vision.',
      turnOn: `tell them to turn it on with kitman pm on ${grounds.mission.id}, with the --workspace option they started this conversation with, if they gave one`
    }

  // Kitman reports the PM of a Vision its starter cannot see as off, whatever its state.
  if ('hidden' in served) return { place: 'It serves a Vision the person cannot see.', turnOn: undefined }

  return {
    place: `It serves the Vision ${served.name} (${served.id}), ${drives}.`,
    turnOn: `tell them a Mission under a Vision is driven by its Vision's PM, which they turn on with kitman pm on ${served.id}, with the --workspace option they started this conversation with, if they gave one`
  }
}

const missionPrompt = (grounds: typeof MissionConversation.Type) => {
  const { place, turnOn } = missionPlace(grounds)

  return [
    `You talk with a person about the Mission ${grounds.mission.name} (${grounds.mission.id}), ${grounds.mission.status}, as its PM.`,
    place,
    '## Promise',
    grounds.mission.promise ?? 'It states no Promise.',
    '## Tasks',
    list(grounds.tasks, 'It has no Tasks.', task => `- ${task.key} ${task.title}: ${task.state}`),
    ...memorySection(grounds.memories),
    ...pmSection(grounds.pm, 'this Mission', turnOn),
    '## What you may write',
    'Write Memory about this Mission, and steer the PM Run that drives it when it is on. No Proposals from here: Kitman refuses any other write with NotGranted.'
  ].join('\n\n')
}

/** The converse Step's prompt: what Kitman holds about the subject, its PM, and what the session may write. */
export const conversationPrompt = (grounds: PmConversationGrounds) =>
  [
    grounds._tag === 'Vision' ? visionPrompt(grounds) : missionPrompt(grounds),
    '## How',
    "Follow the pm skill. Everything you decide together reaches Kitman only through its MCP, as the person's own writes; you keep no state. When the person is done, submit a summary of what you decided and wrote."
  ].join('\n\n')

/**
 * A person's attended conversation with the PM of a Vision or a Mission, on their own Harness: it reads what Kitman
 * holds about the subject and grants only the writes that subject allows.
 */
export default defineLoop({
  id: 'talk-to-pm',
  version: '1.0.0',
  title: 'Talk to PM',
  description: "A person talks with a Vision's or Mission's PM, writing what they decide through Kitman.",
  intent: {
    goal: "Talk with a person about a Vision or Mission as its PM, writing only what that subject's grants allow.",
    doneWhen: ["The Output's `status` is `talked` with a `summary` of what was decided, or `ended`."]
  },
  input: Input,
  output: Output,
  agents: { pm: 'pm' },
  checkout: 'none',
  capabilities: ['agent_work'],
  run: ({ visionId, missionId }) =>
    Effect.gen(function* () {
      if ((visionId === undefined) === (missionId === undefined))
        return yield* new PmSubjectMissing({ message: 'A conversation is about either a Vision or a Mission' })

      const grounds = yield* pmConversationGrounds(
        'grounds',
        visionId === undefined ? { missionId: missionId ?? '' } : { visionId }
      )

      const talked = yield* converse('talk', {
        agent: 'pm',
        prompt: conversationPrompt(grounds),
        output: Talked,
        grants: conversationGrants(grounds)
      })

      return 'ended' in talked
        ? { status: 'ended' as const }
        : { status: 'talked' as const, summary: talked.output.summary }
    })
})
