import {
  type CalledLoop,
  changeRequest,
  ChangeRequestResult,
  runContext,
  defineLoop,
  ResolvedDeliveryTarget,
  syncBase,
  writeBack
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { DeliveryFields, deliveryLayerWords, epicOf, ownDeliveryTarget } from './delivery'
import conductor from './conductor'
import { ConductorOutput, unlandedOutput, UnlandedFields } from './conductor-output'
import { conducted } from './landed'

export const LandEpicInput = Schema.Struct({
  taskId: Schema.String.annotate({ description: 'The epic: a Task with sub-tasks.' }),
  landsEpic: Schema.optional(Schema.Boolean).annotate({
    description:
      "Marks the Loop that works on the epic's own branch: Kitman puts the Run there, never force-pushing it."
  }),
  merge: Schema.optional(Schema.Boolean).annotate({
    description: "Merges the epic's ChangeRequest once it is approved, green and mergeable, without asking."
  }),
  ...DeliveryFields
})

export const LandEpicOutput = Schema.Struct({
  status: Schema.Literals([
    /** The Task delivers to the default branch, or has no epic: there is no epic branch to land. */
    'not_epic',
    /** The epic branch took in the default branch; its sub-tasks are not all done, so it waits. */
    'synced',
    /** The epic is done already: its ChangeRequest to the default branch merged. */
    'landed',
    /** The default branch conflicts with the epic branch in files the agent could not settle. */
    'conflict',
    /** Every sub-task is done: the epic's ChangeRequest is open, and Conductor saw it as far as `landed` says. */
    'opened'
  ]).annotate({
    description:
      "not_epic, synced with the default branch, landed already, conflict, or opened the epic's ChangeRequest."
  }),
  reason: Schema.String.annotate({ description: 'Why it ended as it did, in a line.' }),
  changeRequest: Schema.optional(ChangeRequestResult).annotate({
    description: "The epic's ChangeRequest into the default branch, once it is open."
  }),
  landed: Schema.optional(ConductorOutput).annotate({
    description: "What Conductor did with the epic's ChangeRequest."
  }),
  ...UnlandedFields,
  deliversTo: Schema.optional(ResolvedDeliveryTarget).annotate({
    description: "Where the Run's delivery landed and the layer it came from."
  })
})

type Output = typeof LandEpicOutput.Type

/**
 * Lands an epic under epic delivery, on the epic's own branch: it merges the default branch in, so the epic branch keeps
 * up with it, and once every sub-task is done opens the epic's ChangeRequest to the default branch and calls Conductor,
 * which merges it and starts Release. Conductor calls it after each sub-task's ChangeRequest merges into the epic branch,
 * and epic.ready starts it once the last sub-task closes, however it closed.
 */
const landEpic = defineLoop({
  id: 'land-epic',
  version: '1.4.0',
  intent: {
    goal: "Keep the epic's branch up to date and merge it to the default branch once every sub-task is done.",
    doneWhen: [
      "The Output's `status` is one of `not_epic`, `synced`, `landed`, `conflict` and `opened`, and its `reason` says why the Run ended there."
    ]
  },
  title: 'Land epic',
  description: "Keeps an epic's branch up to date and, once every sub-task is done, merges it to the default branch.",
  input: LandEpicInput,
  output: LandEpicOutput,
  agents: { implementer: 'implementer' },
  checkout: 'write',
  capabilities: ['agent_work', 'change_request', 'write_back', 'ask', 'call'],
  calls: (): readonly CalledLoop[] => [conductor],
  when: [{ event: 'epic.ready', input: { taskId: 'taskId' } }],
  run: input =>
    Effect.gen(function* () {
      const epic = epicOf(input)
      const recorded = input.deliversTo === undefined ? undefined : { deliversTo: input.deliversTo }

      if (epic === undefined)
        return {
          status: 'not_epic',
          reason:
            input.deliversTo === undefined
              ? 'The Task delivers to no epic branch'
              : `The Task lands ${input.deliversTo.target === 'epic_branch' ? 'on no epic' : 'on the default branch'}, as ${deliveryLayerWords[input.deliversTo.layer]} says`,
          ...recorded
        } satisfies Output

      if (epic.done)
        return {
          status: 'landed',
          reason: `Epic ${epic.key} is done: its ChangeRequest merged into ${epic.defaultBranch}`,
          ...recorded
        } satisfies Output

      const synced = yield* syncBase('sync-default', { agent: 'implementer', target: epic.defaultBranch })

      if (synced.status === 'conflict')
        return {
          status: 'conflict',
          reason: `${epic.defaultBranch} conflicts with ${epic.branch} in ${synced.files.join(', ')}: ${synced.reason}`,
          ...recorded
        } satisfies Output

      // The epic's open ChangeRequest an earlier Run opened, as Kitman puts the Run on it.
      const { continuing } = yield* runContext

      if (!epic.subTasksDone && continuing === undefined)
        return {
          status: 'synced',
          reason: `${epic.branch} is up to date with ${epic.defaultBranch}; ${epic.key} lands once every sub-task is done`,
          ...recorded
        } satisfies Output

      const opened =
        continuing === undefined
          ? yield* changeRequest('epic-change-request', {
              title: `${epic.key} Land the epic`,
              body: [
                `Lands epic ${epic.key} on ${epic.defaultBranch}: every sub-task is done, and each merged into ${epic.branch} through its own ChangeRequest.`,
                `${epic.branch} took in ${epic.defaultBranch} before this opened.`
              ].join('\n\n')
            })
          : { id: continuing.changeRequestId, number: continuing.number, url: continuing.url }

      if (continuing === undefined)
        yield* writeBack('write-back', { milestone: 'change_request_opened', changeRequestUrl: opened.url })

      const landed = yield* conducted('conductor', {
        changeRequestId: opened.id,
        taskId: epic.taskId,
        ...(input.merge === undefined ? undefined : { merge: input.merge }),
        ...ownDeliveryTarget(input)
      })

      return {
        status: 'opened',
        reason: `${opened.url} lands ${epic.key}; Conductor ended ${landed.status}: ${landed.reason}`,
        changeRequest: opened,
        landed,
        ...unlandedOutput(landed),
        ...recorded
      } satisfies Output
    })
})

export default landEpic
