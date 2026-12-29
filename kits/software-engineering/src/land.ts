import {
  type CalledLoop,
  changeRequest,
  ChangeRequestResult,
  compare,
  type Comparison,
  defineLoop,
  mergedChangeRequest,
  pipelineStatus,
  ReleaseTrigger,
  type RunStarter,
  runContext,
  waitFor
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import conductor from './conductor'
import { ConductorOutput, unlandedOutput } from './conductor-output'
import { conducted as conductedAs } from './landed'

export const LandInput = Schema.Struct({
  source: Schema.String.annotate({ description: 'The branch to deliver, such as release/next.' }),
  target: Schema.optional(Schema.String).annotate({
    description: "Where to deliver it; the branch `source` delivers into when left out, else the repository's default."
  }),
  hold: Schema.optional(Schema.Boolean).annotate({
    description: 'Gets the ChangeRequest level, green and approved, and stops as ready, merging nothing.'
  }),
  title: Schema.optional(Schema.String).annotate({
    description: "The ChangeRequest's title; `Land <source> into <target>` when left out."
  }),
  repoBindingId: Schema.optional(Schema.String).annotate({
    description: "The repository to land in; the Team's default repository when left out."
  }),
  changeRequestId: Schema.optional(Schema.String).annotate({
    description:
      'The open ChangeRequest from `source` into `target` to work on, opening none, as `delivery.conflicted` names the one that conflicts.'
  }),
  deliversInto: Schema.optional(Schema.String).annotate({
    description: "Set by Kitman: the branch `source` delivers into, when it is a Milestone's or a Mission's branch."
  }),
  merge: Schema.optional(Schema.Boolean).annotate({
    description: 'Merges once it is level, green and approved without asking, as when a Release already asked.'
  }),
  head: Schema.optional(Schema.String).annotate({
    description:
      'The head of `source` approved to merge, as a Release gated it: Land ends as `moved` at any other, and Conductor merges only it or a catch-up of it.'
  }),
  waitForBranch: Schema.optional(Schema.Boolean).annotate({
    description:
      'Waits, for about eight days, for another Run that works the source branch to leave it, instead of ending as busy; and reads partial when another Team holds the ChangeRequest.'
  }),
  releaseTrigger: Schema.optional(ReleaseTrigger).annotate({
    description:
      "Conductor's own release trigger; `manual` starts no Release after the merge, as when a Release lands it."
  })
})

export const LandOutput = Schema.Struct({
  status: Schema.Literals(['landed', 'ready', 'nothing', 'elsewhere', 'busy', 'needs_you', 'moved']).annotate({
    description:
      'landed: merged; ready: held level, green and approved; nothing: the branches do not differ, or the ChangeRequest it was given no longer delivers them; elsewhere: another Team holds the ChangeRequest; busy: another Run, such as the Conductor of an earlier Land, works the source branch; needs_you: Conductor stopped for a person; moved: the ChangeRequest is at another head than `head`, so nothing merged.'
  }),
  reason: Schema.String.annotate({ description: 'Why it ended as it did, in a line.' }),
  revision: Schema.optional(Schema.String).annotate({ description: 'The merge revision, once it landed.' }),
  team: Schema.optional(Schema.String).annotate({
    description: 'The Team that holds the ChangeRequest, when elsewhere.'
  }),
  changeRequest: Schema.optional(ChangeRequestResult).annotate({ description: 'The ChangeRequest that delivers it.' }),
  conflicts: Schema.optional(Schema.Array(Schema.String)).annotate({
    description:
      "With hold, the files of a conflict with `target` Conductor could not settle; Kitman tells the Mission's lead when a delivery Event started the Run."
  }),
  conductor: Schema.optional(ConductorOutput).annotate({ description: 'What Conductor did with the ChangeRequest.' }),
  unsettled: Schema.optional(Schema.Array(Schema.String)).annotate({
    description:
      'What still stands because another Run held the branch, or with `waitForBranch` another Team the ChangeRequest, or because no Conductor could start, so the Run reads partial.'
  })
})

type Output = typeof LandOutput.Type

/** What Conductor did, or that Kitman refused it because another Run works the branch or the ChangeRequest closed. */
type Conducted = typeof ConductorOutput.Type | { readonly busy: string } | { readonly gone: string }

const conductorStatus = {
  merged: 'landed',
  ready: 'ready',
  needs_you: 'needs_you',
  handed_back: 'needs_you'
} as const satisfies { readonly [status in (typeof ConductorOutput.Type)['status']]: Output['status'] }

/** How the forge names a ChangeRequest in a description, so the list names no title and no Task. */
const reference = (provider: string, change: { readonly number: string; readonly url: string }) =>
  provider === 'gitlab' ? `!${change.number}` : provider === 'github' ? `#${change.number}` : change.url

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

const bodyOf = (source: string, target: string, provider: string, { ahead, truncated }: Comparison) =>
  [
    `Delivers ${source} into ${target}.`,
    ahead.changeRequests.length === 0
      ? `It carries no merged ChangeRequest Kitman knows ${target} lacks.`
      : [
          `The merged ChangeRequests it carries that ${target} lacks:`,
          '',
          ...ahead.changeRequests.map(change => `- ${reference(provider, change)}`)
        ].join('\n'),
    ...(truncated === true ? [`It carries more than these; the list stops short.`] : []),
    ...(ahead.unlinked === 0 ? [] : [`${plural(ahead.unlinked, 'commit')} reached ${source} through no ChangeRequest.`])
  ].join('\n\n')

const between = { source: 'branch', target: 'base', repoBindingId: 'repository' }

/** Kitman records these only from what the forge said, and a Run they start never merges, whatever its Input says. */
const deliveryEvents: readonly string[] = ['delivery.missing', 'delivery.conflicted']

const startedByDelivery = (startedBy: RunStarter) =>
  startedBy.kind === 'event' && deliveryEvents.includes(startedBy.type)

/** How long a Land that waits for its branch, as a conflict's does, waits each time, about eight days in all. */
const busyWaits = ['10 minutes', '30 minutes', '1 hour', '2 hours', '4 hours', '8 hours', ...Array(8).fill('1 day')]

/**
 * Opens the ChangeRequest from `source` into `target`, or continues on the open one. With `mustDeliver`, one another
 * Team holds is left unsettled, so the Run reads partial.
 */
const openOrContinue = (
  source: string,
  target: string,
  {
    title,
    provider,
    mustDeliver
  }: { readonly title: string | undefined; readonly provider: string; readonly mustDeliver: boolean }
) =>
  Effect.gen(function* () {
    const delivers = yield* compare('delivers', { base: `origin/${target}`, head: `origin/${source}` })

    const opened = yield* changeRequest('change-request', {
      source,
      target,
      title: title ?? `Land ${source} into ${target}`,
      body: bodyOf(source, target, provider, delivers)
    })

    if (opened.status === 'nothing')
      return {
        status: 'stop',
        output: { status: 'nothing', reason: `${target} already has every commit of ${source}` } satisfies Output
      } as const

    if (opened.status === 'elsewhere')
      return {
        status: 'stop',
        output: {
          status: 'elsewhere',
          reason: `${opened.team} holds the ChangeRequest from ${source} into ${target}`,
          team: opened.team,
          ...(mustDeliver
            ? { unsettled: [`${opened.team} holds the ChangeRequest from ${source} into ${target}, so nothing merged`] }
            : undefined)
        } satisfies Output
      } as const

    return {
      status: 'open',
      id: opened.id,
      changeRequestOutput: { changeRequest: { id: opened.id, number: opened.number, url: opened.url } }
    } as const
  })

/** The ChangeRequest Land was given, while it still goes from `source` into `target`; Land opens no other. */
const delivering = (changeRequestId: string, source: string, target: string) =>
  Effect.map(pipelineStatus('delivering', { changeRequestId }), read =>
    read.sourceBranch === source && read.targetBranch === target
      ? ({ status: 'open', id: changeRequestId, changeRequestOutput: {} } as const)
      : ({
          status: 'stop',
          output: {
            status: 'nothing',
            reason: `ChangeRequest ${changeRequestId} no longer goes from ${source} into ${target}`
          } satisfies Output
        } as const)
  )

/**
 * Delivers `source` into `target`: opens the ChangeRequest between them, or continues on the open one, its body listing
 * the merged ChangeRequests it carries by their forge references, and calls Conductor to merge it, or with `hold` to
 * get it level, green and approved and stop. It starts held on `delivery.missing`, so a target branch has its
 * ChangeRequest open from its first merge, and on `delivery.conflicted`, so a conflict is settled when it appears.
 */
const land = defineLoop({
  id: 'land',
  version: '1.4.0',
  intent: {
    goal: 'Deliver one branch into another through a ChangeRequest, or say why nothing merged.',
    doneWhen: [
      "The Output's `status` is one of `landed`, `ready`, `nothing`, `elsewhere`, `busy`, `needs_you` and `moved`, and its `reason` says why the Run ended there."
    ]
  },
  title: 'Land',
  description: 'Delivers one branch into another through a ChangeRequest that Conductor merges.',
  input: LandInput,
  output: LandOutput,
  agents: {},
  checkout: 'read',
  when: [
    { name: 'open-delivery', event: 'delivery.missing', input: between, values: { hold: true } },
    {
      name: 'level-delivery',
      event: 'delivery.conflicted',
      input: { ...between, changeRequestId: 'changeRequestId' },
      values: { hold: true }
    }
  ],
  capabilities: ['change_request', 'read_change_request', 'verify', 'ask', 'call'],
  calls: (): readonly CalledLoop[] => [conductor],
  run: input =>
    Effect.gen(function* () {
      const { repository, startedBy } = yield* runContext

      if (repository === undefined) return yield* Effect.die(new Error('Land needs a repository to land in'))

      const { source } = input
      const target = input.target ?? input.deliversInto ?? repository.defaultBranch
      const hold = input.hold === true || startedByDelivery(startedBy)
      const given = input.changeRequestId
      const waits = given !== undefined || input.waitForBranch === true

      const opened =
        given === undefined
          ? yield* openOrContinue(source, target, {
              title: input.title,
              provider: repository.repoBinding.provider,
              mustDeliver: input.waitForBranch === true
            })
          : yield* delivering(given, source, target)

      if (opened.status !== 'open') return opened.output

      const { changeRequestOutput } = opened
      const changeRequestId = opened.id
      const approvedHead = input.head?.toLowerCase()

      if (approvedHead !== undefined) {
        const { head } = yield* pipelineStatus('head', { changeRequestId })

        if (head.toLowerCase() !== approvedHead)
          return {
            status: 'moved',
            reason: `${source} moved to ${head} after ${approvedHead} was approved to merge, so nothing was merged`,
            ...changeRequestOutput
          } satisfies Output
      }

      const conductorIn = (step: string) =>
        conductedAs(step, {
          changeRequestId,
          ...(hold ? { hold: true } : input.merge === true ? { merge: true, level: true } : undefined),
          ...(approvedHead === undefined ? undefined : { head: approvedHead }),
          ...(input.releaseTrigger === undefined ? undefined : { releaseTrigger: input.releaseTrigger })
        }).pipe(
          Effect.catchTag('StepFailed', refused =>
            refused.code === 'task_branch_busy' || refused.code === 'epic_landing'
              ? Effect.succeed<Conducted>({ busy: refused.reason })
              : refused.code === 'change_request_not_open'
                ? Effect.succeed<Conducted>({ gone: refused.reason })
                : Effect.fail(refused)
          )
        )

      let conducted: Conducted = yield* conductorIn('conductor')

      // A conflict waits for the Run on the branch to leave it, so it is settled, or its lead hears it was not.
      for (const [attempt, timeout] of busyWaits.entries()) {
        if (!('busy' in conducted) || !waits) break

        const closed = yield* waitFor(`branch-free:${attempt + 1}`, {
          event: 'change_request.closed',
          filter: { changeRequestId },
          timeout
        }).pipe(
          Effect.as(true),
          Effect.catchTag('WaitTimedOut', () => Effect.succeed(false))
        )

        conducted = closed
          ? { gone: `ChangeRequest ${changeRequestId} closed` }
          : yield* conductorIn(`conductor:${attempt + 1}`)
      }

      if ('gone' in conducted)
        return {
          status: 'nothing',
          reason: `The ChangeRequest no longer delivers ${source} into ${target}: ${conducted.gone}`
        } satisfies Output

      if ('busy' in conducted)
        return !waits
          ? ({ status: 'busy', reason: conducted.busy, ...changeRequestOutput } satisfies Output)
          : ({
              status: 'needs_you',
              reason: `${source} ${input.waitForBranch === true ? 'is not in' : 'conflicts with'} ${target}, and another Run still worked the branch after eight days: ${conducted.busy}`,
              conflicts: [],
              unsettled: [`Another Run still worked the branch after eight days: ${conducted.busy}`],
              ...changeRequestOutput
            } satisfies Output)

      // Conductor knows the revision only of a merge it made; one a person or another Run made, Kitman recorded.
      const revision =
        conducted.status === 'merged'
          ? (conducted.revision ?? (yield* mergedChangeRequest('merged', { changeRequestId })).mergeRevision)
          : undefined

      return {
        status: conductorStatus[conducted.status],
        reason: conducted.reason,
        ...(revision === undefined ? undefined : { revision }),
        ...(conducted.conflicts === undefined ? undefined : { conflicts: conducted.conflicts }),
        ...changeRequestOutput,
        conductor: conducted,
        ...unlandedOutput(conducted)
      } satisfies Output
    })
})

export default land
