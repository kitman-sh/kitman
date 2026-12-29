import {
  applyChange,
  ask,
  type CalledLoop,
  changeRequest,
  ChangeRequestResult,
  defineLoop,
  mergedChangeRequest,
  recordRevert,
  type MergedChangeRequest
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { implementer } from './agents'
import { verifyHead } from './change-request-body'
import conductor from './conductor'
import { ConductorOutput, unlandedOutput, UnlandedFields } from './conductor-output'
import { conducted } from './landed'
import { OneSentence } from './text-limits'

const Input = Schema.Struct({
  changeRequestId: Schema.String.annotate({
    description:
      'The merged ChangeRequest whose change to take back out; the Run starts from the branch it merged into.'
  }),
  reason: Schema.optional(Schema.String).annotate({
    description: 'Why it comes out, for the revert ChangeRequest and the note on each Task moved back.'
  }),
  reverts: Schema.optional(Schema.Boolean).annotate({
    description:
      'Marks the Loop that takes a merged change back out: Kitman starts the Run from the branch the ChangeRequest merged into, for no Task.'
  })
})

const Dependent = Schema.Struct({
  reference: Schema.String,
  url: Schema.String,
  files: Schema.Array(Schema.String)
})

const Output = Schema.Struct({
  status: Schema.Literals(['reverted', 'opened', 'already', 'not_merged', 'conflict', 'stopped']).annotate({
    description:
      'reverted: the revert landed and the Tasks moved back; opened: Conductor did not land it; already: the branch has no change to take out; not_merged; conflict: later changes conflict where the agent could not settle them; stopped: a person stopped it.'
  }),
  reason: Schema.String.annotate({ description: 'Why it ended as it did, in a line.' }),
  shippedIn: Schema.optional(Schema.String).annotate({
    description: 'The first full version that shipped the change, when one did.'
  }),
  dependents: Schema.optional(Schema.Array(Dependent)).annotate({
    description: 'The later ChangeRequests into the branch that changed what the revert conflicted on.'
  }),
  changeRequest: Schema.optional(ChangeRequestResult).annotate({ description: 'The revert ChangeRequest.' }),
  landed: Schema.optional(ConductorOutput).annotate({ description: 'What Conductor did with the revert.' }),
  ...UnlandedFields,
  reopened: Schema.optional(
    Schema.Array(Schema.Struct({ key: Schema.String, state: Schema.optional(Schema.String) }))
  ).annotate({ description: "The original's Tasks, with the state each moved back to." })
})

type Output = typeof Output.Type

type Dependent = typeof Dependent.Type

/** A Task key as the forge's signals find one in a title: upper-cased, with no word boundary. */
const signalledKey = /[A-Z][A-Z0-9]*-[0-9]+/u

/** The revert's title names the original but no Task key, so merging it completes none of the Tasks it reopens. */
export const revertTitle = (original: Pick<MergedChangeRequest, 'reference' | 'title'>) => {
  const title = original.title
    .replace(/[a-z][a-z0-9]*-[0-9]+/giu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()

  const kept = signalledKey.test(title.toUpperCase()) ? '' : title

  return `Revert ${original.reference} ${kept}`.trim().slice(0, 200)
}

const DependentsAnswer = Schema.Struct({
  dependents: Schema.Array(
    Schema.Struct({
      /** The id of a ChangeRequest from the list. */
      changeRequestId: Schema.String,
      /** The conflicting files it changed. */
      files: Schema.Array(Schema.String),
      why: OneSentence
    })
  )
})

const dependentsPrompt = (original: MergedChangeRequest, files: readonly string[], settled: boolean) =>
  [
    `Kitman reverted ${original.reference} "${original.title}" on this branch, and the revert conflicted with what ${original.targetBranch} did since in: ${files.join(', ')}. ${settled ? 'Those conflicts are settled in the last commit.' : 'Kitman put the branch back as it was.'}`,
    `Find which of these ChangeRequests, merged into ${original.targetBranch} after it, changed those files: run \`git log --format='%H %s' ${original.mergeRevision ?? original.targetBranch}..HEAD -- <files>\` and match each commit to a ChangeRequest below by its merge revision, or by a subject that names it.`,
    original.later
      .map(
        later =>
          `- ${later.id}: ${later.reference} ${later.title}${later.mergeRevision === undefined ? '' : ` (merged as ${later.mergeRevision})`}`
      )
      .join('\n'),
    'Change no file and commit nothing. Answer with each ChangeRequest that changed those files, by its id, with the files and why it depends on the reverted change in a line.'
  ].join('\n\n')

/** The later ChangeRequests into the branch that changed the files the revert conflicted on, as an agent finds them. */
const dependentsOf = (original: MergedChangeRequest, files: readonly string[], settled: boolean) =>
  original.later.length === 0
    ? Effect.succeed([])
    : Effect.map(
        implementer('find-dependents', {
          prompt: dependentsPrompt(original, files, settled),
          output: DependentsAnswer,
          timeout: '20 minutes'
        }),
        ({ dependents }): readonly Dependent[] =>
          original.later.flatMap(later => {
            const named = dependents.find(dependent => dependent.changeRequestId === later.id)

            return named === undefined ? [] : [{ reference: later.reference, url: later.url, files: named.files }]
          })
      )

const dependentWords = (dependents: readonly Dependent[]) =>
  dependents.length === 0
    ? 'No later ChangeRequest Kitman knows of changed them.'
    : `Later changes depend on it: ${dependents.map(dependent => `${dependent.reference} (${dependent.files.join(', ')})`).join('; ')}.`

/** Its first full version, and the prereleases that had it, in words. */
const shippedWords = (original: MergedChangeRequest) => {
  const full = original.releases.find(release => !release.prerelease)
  const prereleases = original.releases.filter(release => release.prerelease).map(release => release.version)

  if (full !== undefined) return `${original.reference} shipped in ${full.version}.`

  return prereleases.length === 0
    ? `${original.reference} is in no Release Kitman recorded.`
    : `${original.reference} is in prereleases ${prereleases.join(', ')}, and in no full version yet.`
}

const revertBody = (input: {
  readonly original: MergedChangeRequest
  readonly reason: string | undefined
  readonly settled: readonly string[]
  readonly dependents: readonly Dependent[]
  readonly failing: readonly string[]
  readonly notRun: readonly string[]
}) =>
  [
    `Reverts ${input.original.reference} [${input.original.title}](${input.original.url}) on \`${input.original.targetBranch}\`.`,
    input.reason === undefined || input.reason.trim() === '' ? undefined : `Why: ${input.reason.trim()}`,
    shippedWords(input.original),
    input.original.tasks.length === 0
      ? undefined
      : `Once it merges, ${input.original.tasks.map(task => task.key).join(', ')} move back to their Team's first started state.`,
    input.settled.length === 0
      ? undefined
      : `The revert conflicted with later changes in ${input.settled.join(', ')}; the agent settled them so that work stays. ${dependentWords(input.dependents)}`,
    input.failing.length === 0 ? undefined : `Checks that fail with the change out: ${input.failing.join(', ')}.`,
    input.notRun.length === 0 ? undefined : `Not verified:\n${input.notRun.map(item => `- ${item}`).join('\n')}`
  ]
    .filter(part => part !== undefined)
    .join('\n\n')

/**
 * Takes a merged ChangeRequest's change back out of the branch it merged into: the Runner reverts it as one commit,
 * the agent settles what later changes conflict with, and a person decides before a revert that later changes depend on
 * goes on. Verified, the revert opens as a ChangeRequest that names the original and Conductor lands it. Once it lands,
 * Kitman records the original reverted, so the Releases that contain it say so, and moves its Tasks back to their
 * Team's first started state with a note on why and for whom.
 */
const revert = defineLoop({
  id: 'revert',
  version: '1.2.0',
  intent: {
    goal: "Take the merged ChangeRequest's change back out of its branch and land the revert, or say why it did not.",
    doneWhen: [
      "The Output's `status` is one of `reverted`, `opened`, `already`, `not_merged`, `conflict` and `stopped`, and its `reason` says why the Run ended there."
    ]
  },
  title: 'Revert',
  description: "Takes a merged ChangeRequest's change back out of its branch and lands the revert.",
  input: Input,
  output: Output,
  agents: { implementer: 'implementer' },
  checkout: 'write',
  capabilities: ['agent_work', 'read_change_request', 'verify', 'change_request', 'write_back', 'ask', 'call'],
  calls: (): readonly CalledLoop[] => [conductor],
  run: input =>
    Effect.gen(function* () {
      const original = yield* mergedChangeRequest('original', { changeRequestId: input.changeRequestId })
      const ref = original.reference
      const shipped = original.releases.find(release => !release.prerelease)?.version
      const shippedIn = shipped === undefined ? undefined : { shippedIn: shipped }

      if (original.status !== 'merged')
        return {
          status: 'not_merged',
          reason: `${ref} is ${original.status}, so it has no change to take out`
        } satisfies Output

      if (original.reverted !== undefined)
        return {
          status: 'already',
          reason: `${ref} was reverted already, at ${original.reverted.at}`,
          ...shippedIn
        } satisfies Output

      const applied = yield* applyChange('revert', {
        agent: 'implementer',
        changeRequestId: original.id,
        revert: true
      })

      if (applied.status === 'already')
        return {
          status: 'already',
          reason: `${original.targetBranch} does not have ${ref}'s change, so there is nothing to take out`,
          ...shippedIn
        } satisfies Output

      if (applied.status === 'conflict') {
        const dependents = yield* dependentsOf(original, applied.files, false)

        yield* ask('conflict', {
          prompt: `Reverting ${ref} conflicts with what ${original.targetBranch} did since, in ${applied.files.join(', ')}, and the agent could not settle them: ${applied.reason}. ${dependentWords(dependents)} ${original.targetBranch} is as it was. ${shippedWords(original)}`,
          options: [
            { value: 'Revert by hand', description: 'A person reverts it and settles those files from here.' },
            { value: 'Leave it in', description: `${ref}'s change stays on ${original.targetBranch}.` }
          ],
          recommended: 'Revert by hand',
          recommendationReason: 'Only a person can say how the later changes should work without it.',
          default: null
        })

        return {
          status: 'conflict',
          reason: `Reverting ${ref} conflicts in ${applied.files.join(', ')}: ${applied.reason}`,
          dependents,
          ...shippedIn
        } satisfies Output
      }

      const dependents = applied.settled.length === 0 ? [] : yield* dependentsOf(original, applied.settled, true)

      if (applied.settled.length > 0) {
        const going = yield* ask('dependents', {
          prompt: `Reverting ${ref} conflicted with later changes to ${original.targetBranch} in ${applied.settled.join(', ')}, and the agent settled them so that work stays. ${dependentWords(dependents)} ${shippedWords(original)} Open the revert?`,
          options: [
            { value: 'Open the revert', description: 'Verifies it, opens its ChangeRequest and lands it.' },
            { value: 'Stop', description: `Nothing is opened, and ${ref}'s change stays on ${original.targetBranch}.` }
          ],
          recommended: 'Open the revert',
          recommendationReason: 'The agent kept the later work, and its checks and review still run before it merges.',
          default: null
        })

        if (going === 'Stop')
          return { status: 'stopped', reason: 'A person stopped the revert', dependents, ...shippedIn } satisfies Output
      }

      const head = yield* verifyHead('verify', applied.revision)

      if (head.failing.length > 0) {
        const going = yield* ask('checks-failed', {
          prompt: `With ${ref}'s change out, ${head.failing.join(', ')} fail on ${original.targetBranch}. Open the revert anyway?`,
          options: [
            {
              value: 'Open it anyway',
              description: 'Opens its ChangeRequest; Conductor fixes what its pipeline fails.'
            },
            { value: 'Stop', description: `Nothing is opened, and ${ref}'s change stays on ${original.targetBranch}.` }
          ],
          recommended: 'Stop',
          recommendationReason: 'Failing checks may mean later changes need the change, which a person should look at.',
          default: null
        })

        if (going === 'Stop')
          return {
            status: 'stopped',
            reason: `A person stopped the revert: ${head.failing.join(', ')} fail without ${ref}'s change`,
            dependents,
            ...shippedIn
          } satisfies Output
      }

      const opened = yield* changeRequest('change-request', {
        title: revertTitle(original),
        body: revertBody({
          original,
          reason: input.reason,
          settled: applied.settled,
          dependents,
          failing: head.failing,
          notRun: head.notRun
        })
      })

      const landed = yield* conducted('conductor', {
        changeRequestId: opened.id,
        branch: original.targetBranch,
        ...(head.notRun.length === 0 ? undefined : { notRun: head.notRun })
      })

      const found = dependents.length === 0 ? undefined : { dependents }

      if (landed.status !== 'merged')
        return {
          status: 'opened',
          reason: `${opened.url} reverts ${ref}; Conductor ended ${landed.status}: ${landed.reason}`,
          changeRequest: opened,
          landed,
          ...unlandedOutput(landed),
          ...found,
          ...shippedIn
        } satisfies Output

      const recorded = yield* recordRevert('record-revert', {
        changeRequestId: original.id,
        revertedBy: opened.id,
        ...(input.reason === undefined ? undefined : { reason: input.reason })
      })

      return {
        status: 'reverted',
        reason: `${opened.url} took ${ref} out of ${original.targetBranch}. ${shippedWords(original)}`,
        changeRequest: opened,
        landed,
        reopened: recorded.tasks.map(task => ({
          key: task.key,
          ...(task.state === undefined ? undefined : { state: task.state })
        })),
        ...found,
        ...shippedIn
      } satisfies Output
    })
})

export default revert
