import {
  agent,
  artifact,
  ChangeRequestResult,
  closeChangeRequest,
  defineLoop,
  DuplicateStep,
  type OpenChangeRequest,
  openChangeRequests,
  ownChangeRequests,
  pipelineStatus,
  step,
  stepName,
  testsNotRunReasons,
  verify,
  VerifyResult
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { implementer } from './agents'
import { landingTierOf, notVerifiedSection, verifyHead, withoutOutput } from './change-request-body'
import { opened } from './opened'
import conductor from './conductor'
import { unlandedOutput, UnlandedFields } from './conductor-output'
import { conducted } from './landed'
import { OneSentence } from './text-limits'

const assessor = agent('assessor')

const Input = Schema.Struct({
  authors: Schema.optional(Schema.NonEmptyArray(Schema.String)).annotate({
    description: "The dependency bots' logins; Renovate's and Dependabot's on GitHub when left out."
  }),
  branch: Schema.optional(Schema.String).annotate({
    description: "The branch the batch targets; the repository's default branch when left out."
  }),
  repoBindingId: Schema.optional(Schema.String).annotate({
    description: "The repository to sweep; the Team's default repository when left out."
  }),
  maxFixRounds: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(5))
  ).annotate({
    description: 'Rounds of fixing what the batch breaks before an update is dropped instead; 2 when left out.'
  })
})

const Decision = Schema.Literals(['batch', 'alone', 'hold'])

const Assessment = Schema.Struct({
  updates: Schema.Array(
    Schema.Struct({
      number: Schema.String,
      /** batch: safe to land with the others; alone: needs its own review; hold: should not land now. */
      decision: Decision,
      reason: Schema.String,
      /** Whether it bumps a major version. */
      major: Schema.Boolean
    })
  )
})

const Batch = Schema.Struct({
  /** The updates now on the branch. */
  applied: Schema.Array(Schema.String),
  /** The updates taken out, each with why. */
  dropped: Schema.Array(Schema.Struct({ number: Schema.String, reason: Schema.String })),
  summary: OneSentence
})

const named = { number: Schema.String, title: Schema.String, url: Schema.String }

const Placed = Schema.Struct({ ...named, reason: Schema.String })

type Placed = typeof Placed.Type

const Output = Schema.Struct({
  status: Schema.Literals(['nothing_to_sweep', 'reported', 'opened', 'landed']).annotate({
    description:
      'nothing_to_sweep: the bots have nothing open; reported: nothing could be batched or it did not pass; opened: the ChangeRequest waits for a person; landed: it is merged.'
  }),
  summary: Schema.String.annotate({ description: 'What the sweep did, in a line.' }),
  landed: Schema.Array(Placed).annotate({ description: 'The updates the batch took in.' }),
  left: Schema.Array(Placed).annotate({
    description: 'Left for a person: updates that go alone, are held, or dropped out of the batch.'
  }),
  reportArtifactId: Schema.optional(Schema.String).annotate({
    description: 'The Artifact holding the report, when it wrote one.'
  }),
  changeRequest: Schema.optional(ChangeRequestResult).annotate({
    description: "The batch's ChangeRequest, when it opened one."
  }),
  ...UnlandedFields
})

type Output = typeof Output.Type

const Update = Schema.Struct({
  ...named,
  body: Schema.String,
  sourceBranch: Schema.String,
  head: Schema.String
})

type Update = typeof Update.Type

const updateOf = ({ number, title, url, body, sourceBranch, head }: typeof OpenChangeRequest.Type): Update => ({
  number,
  title,
  url,
  body,
  sourceBranch,
  head
})

const defaultAuthors = ['renovate[bot]', 'dependabot[bot]'] as const

const listing = (requests: readonly Update[]) =>
  requests
    .map(request =>
      [
        `### !${request.number} ${request.title}`,
        `Branch \`${request.sourceBranch}\` at ${request.head}, ${request.url}`,
        request.body
      ].join('\n\n')
    )
    .join('\n\n')

const assessPrompt = (requests: readonly Update[]) =>
  [
    'These dependency updates are open. Read each one’s changelog and breaking-change notes, and what in this repository uses it.',
    listing(requests),
    'Decide for each: batch when it is safe to land with the others; alone when it needs its own review, such as a breaking change that needs code changes; hold when it should not land now, saying why.',
    'Say whether it bumps a major version. Change nothing.'
  ].join('\n\n')

const batchPrompt = (requests: readonly Update[], target: string) =>
  [
    `Bring these dependency updates onto this branch, which starts from ${target}: for each, merge \`origin/<branch>\` at the head named; Kitman fetched origin just before this Step, so do not fetch. Where lockfiles conflict, regenerate them with the package manager instead of hand-merging.`,
    listing(requests),
    'An update that cannot be brought in cleanly is dropped: leave it out and say why. Commit nothing yourself; Kitman pushes what you leave.'
  ].join('\n\n')

const FailedCheck = Schema.Struct({ name: Schema.String, command: Schema.String })

const failedChecks = (head: VerifyResult) => head.checks.filter(check => check.status === 'failed')

const fixPrompt = (failed: readonly (typeof FailedCheck.Type)[], applied: readonly string[]) =>
  [
    `The batch of ${applied.map(number => `!${number}`).join(', ')} fails these checks:`,
    ...failed.map(check => `- ${check.name}: \`${check.command}\``),
    'Fix what an update broke, the way its changelog says to. If an update cannot be fixed in a small change, take it back out and drop it with the reason. Commit nothing yourself.'
  ].join('\n\n')

const supersedes = 'Supersedes:'

/** An update a batch brings in, at the head it was brought in at. */
const Landing = Schema.Struct({ ...named, head: Schema.String })

type Landing = typeof Landing.Type

const supersededLine = (update: Landing) => `- !${update.number} ${update.title} (${update.url}) at ${update.head}`

/** The updates a batch's description says it supersedes, as `supersededLine` wrote them. */
const supersededIn = (body: string): readonly Landing[] => {
  const after = body.split(supersedes)[1] ?? ''
  const listed = after.split('Left for a person:')[0] ?? ''

  return listed.split('\n').flatMap(line => {
    const found = /^- !(\S+) (.+) \((\S+)\) at (\S+)$/u.exec(line.trim())

    return found === null
      ? []
      : [{ number: found[1] ?? '', title: found[2] ?? '', url: found[3] ?? '', head: found[4] ?? '' }]
  })
}

const reportText = (landing: readonly Placed[], left: readonly Placed[], heading: string) =>
  [
    heading,
    ...(landing.length === 0 ? [] : ['Landing:', ...landing.map(update => `- !${update.number} ${update.title}`)]),
    ...(left.length === 0
      ? []
      : ['Left for a person:', ...left.map(update => `- !${update.number} ${update.title}: ${update.reason}`)])
  ].join('\n')

export class Listed extends Schema.TaggedClass<Listed>()('Listed', { updates: Schema.Array(Update) }) {}

export class NothingToSweep extends Schema.TaggedClass<NothingToSweep>()('NothingToSweep', {}) {}

/** A batch an earlier Sweep left open, which is landed instead of batching again beside it. */
export class LeftOpen extends Schema.TaggedClass<LeftOpen>()('LeftOpen', {
  changeRequest: ChangeRequestResult,
  /** The updates its description says it supersedes. */
  landing: Schema.Array(Landing),
  /** The tests verify never ran at its head, which are for a person to run before it lands. */
  notRun: Schema.Array(Schema.String)
}) {}

/** Lists what there is to sweep: the batch an earlier Sweep left open, or else the bots' open ChangeRequests. */
export const listed = step('listed', {
  payload: { authors: Schema.NonEmptyArray(Schema.String) },
  success: Schema.Union([Listed, NothingToSweep, LeftOpen]),
  run: ({ authors }) =>
    Effect.gen(function* () {
      const [batch] = (yield* ownChangeRequests('earlier')).changeRequests

      if (batch !== undefined) {
        const pipeline = yield* pipelineStatus('earlier-head', {
          changeRequestId: batch.id,
          forgeChecksRequired: true
        })

        const { notRun } = yield* verifyHead('earlier-verify', pipeline.head, landingTierOf(pipeline))

        return new LeftOpen({
          changeRequest: { id: batch.id, number: batch.number, url: batch.url },
          landing: supersededIn(batch.body),
          notRun
        })
      }

      const { changeRequests } = yield* openChangeRequests('bots', { authors })

      return changeRequests.length === 0 ? new NothingToSweep() : new Listed({ updates: changeRequests.map(updateOf) })
    })
})

export class Assessed extends Schema.TaggedClass<Assessed>()('Assessed', {
  decisions: Schema.Array(Schema.Struct({ number: Schema.String, decision: Decision, reason: Schema.String }))
}) {}

/** Decides for each update whether it is batched, goes alone or is held; a major version bump is never batched. */
export const assessed = step('assessed', {
  payload: { updates: Schema.Array(Update) },
  success: Assessed,
  run: ({ updates }) =>
    Effect.map(
      assessor('assess', { prompt: assessPrompt(updates), output: Assessment }),
      assessment =>
        new Assessed({
          decisions: updates.map(({ number }) => {
            const decided = assessment.updates.find(update => update.number === number)

            if (decided === undefined) return { number, decision: 'hold', reason: 'It was not assessed' }

            return decided.major && decided.decision === 'batch'
              ? { number, decision: 'alone', reason: `A major version bump goes alone. ${decided.reason}` }
              : { number, decision: decided.decision, reason: decided.reason }
          })
        })
    )
})

const toBatch = (updates: readonly Update[], { decisions }: Assessed) =>
  updates.filter(({ number }) => decisions.some(entry => entry.number === number && entry.decision === 'batch'))

const notBatched = (updates: readonly Update[], { decisions }: Assessed): readonly Placed[] =>
  updates.flatMap(({ number, title, url }) => {
    const decided = decisions.find(entry => entry.number === number)

    return decided === undefined || decided.decision === 'batch' ? [] : [{ number, title, url, reason: decided.reason }]
  })

export class Mended extends Schema.TaggedClass<Mended>()('Mended', {
  batch: Batch,
  /** Less what its checks printed, which its verify Step's entry holds. */
  head: VerifyResult
}) {}

/** One round of fixing what the batch breaks, or dropping the update that breaks it, and verifying again. */
export const mended = step('mended', {
  payload: { applied: Schema.Array(Schema.String), failing: Schema.Array(FailedCheck) },
  success: Mended,
  run: ({ applied, failing }) =>
    Effect.gen(function* () {
      const batch = yield* implementer('fix', { prompt: fixPrompt(failing, applied), output: Batch })
      const head = yield* verify('verify', {})

      return new Mended({ batch, head: withoutOutput(head) })
    })
})

export class Verified extends Schema.TaggedClass<Verified>()('Verified', {
  summary: Schema.String,
  landing: Schema.Array(Landing),
  /** Batched, but closed meanwhile or dropped out. */
  left: Schema.Array(Placed),
  /** Less what its checks printed, which its verify Step's entry holds. */
  head: VerifyResult
}) {}

/** Nothing could be batched, or the batch did not pass. */
export class NothingLeft extends Schema.TaggedClass<NothingLeft>()('NothingLeft', {
  reason: Schema.String,
  /** What was batched, each with why it does not land. */
  left: Schema.Array(Placed)
}) {}

/** Brings the batch onto the branch from the bots' heads as they are now, verifies it and fixes what it breaks. */
export const batched = step('batched', {
  payload: {
    batch: Schema.Array(Update),
    authors: Schema.NonEmptyArray(Schema.String),
    target: Schema.optional(Schema.String).annotate({
      description: 'The branch the batch targets; the default branch when left out.'
    }),
    maxFixRounds: Schema.Int.annotate({ description: 'Rounds of fixing what the batch breaks.' })
  },
  success: Schema.Union([Verified, NothingLeft]),
  run: ({ batch, authors, target = 'the default branch', maxFixRounds }) =>
    Effect.gen(function* () {
      if (batch.length === 0) return new NothingLeft({ reason: 'Nothing is safe to batch.', left: [] })

      // The bots rebase on their own schedule: build from their heads as they are now, not as assessed.
      const now = (yield* openChangeRequests('bots', { authors })).changeRequests.map(updateOf)
      const open = now.filter(update => batch.some(({ number }) => number === update.number))

      const gone = batch.flatMap(({ number, title, url }) =>
        open.some(update => update.number === number)
          ? []
          : [{ number, title, url, reason: 'It was closed or merged while Sweep ran' }]
      )

      let onBranch = yield* implementer('batch', { prompt: batchPrompt(open, target), output: Batch })
      let head = withoutOutput(yield* verify('verify', {}))
      const dropped = new Map(onBranch.dropped.map(drop => [drop.number, drop.reason]))

      for (let round = 1; !head.passed && round <= maxFixRounds && onBranch.applied.length > 0; round++) {
        const fixed = yield* mended({
          applied: onBranch.applied,
          failing: failedChecks(head).map(({ name, command }) => ({ name, command }))
        })

        onBranch = fixed.batch
        head = fixed.head

        for (const drop of onBranch.dropped) dropped.set(drop.number, drop.reason)
      }

      const droppedOut = open.flatMap(({ number, title, url }) => {
        const reason =
          dropped.get(number) ?? (onBranch.applied.includes(number) ? undefined : 'It was not brought onto the branch')

        return reason === undefined ? [] : [{ number, title, url, reason }]
      })

      const left = [...gone, ...droppedOut]

      const landing = onBranch.applied.flatMap(applied =>
        open.flatMap(({ number, title, url, head }) => (number === applied ? [{ number, title, url, head }] : []))
      )

      if (landing.length === 0) return new NothingLeft({ reason: 'No update survived the batch.', left })

      if (!head.passed)
        return new NothingLeft({
          reason: `The batch still fails ${failedChecks(head)
            .map(check => check.name)
            .join(', ')} after ${maxFixRounds} rounds of fixing.`,
          left: [
            ...left,
            ...landing.map(({ head: _head, ...update }) => ({ ...update, reason: 'The batch did not pass' }))
          ]
        })

      return new Verified({ summary: onBranch.summary, landing, left, head })
    })
})

export class Closed extends Schema.TaggedClass<Closed>()('Closed', {}) {}

/** The bot pushed `head` after it was batched, so it stays open: that head landed nowhere. */
export class Moved extends Schema.TaggedClass<Moved>()('Moved', { head: Schema.String }) {}

/** Closes one superseded ChangeRequest, at the head the batch landed. */
export const closed = step('closed', {
  payload: { number: Schema.String, head: Schema.String, batchUrl: Schema.String },
  key: ({ number }) => number,
  success: Schema.Union([Closed, Moved]),
  run: ({ number, head, batchUrl }) =>
    Effect.map(
      closeChangeRequest('close', {
        number,
        head,
        note: `Landed in ${batchUrl} with the other dependency updates Sweep verified together.`
      }),
      result => (result.head === undefined ? new Closed() : new Moved({ head: result.head }))
    )
})

export class Superseded extends Schema.TaggedClass<Superseded>()('Superseded', {
  /** Left open, each at the head the bot pushed after it was batched. */
  moved: Schema.Array(Schema.Struct({ number: Schema.String, head: Schema.String }))
}) {}

/** Closes the ChangeRequests a merged batch landed, each with a note pointing at the batch. */
export const superseded = step('superseded', {
  payload: {
    landing: Schema.Array(Schema.Struct({ number: Schema.String, head: Schema.String })),
    batchUrl: Schema.String
  },
  success: Superseded,
  run: ({ landing, batchUrl }) =>
    Effect.map(
      Effect.forEach(landing, ({ number, head }, index) =>
        Effect.gen(function* () {
          // A second visit of a keyed Step would close it again; a number listed twice is a duplicate Step.
          if (landing.findIndex(entry => entry.number === number) < index)
            return yield* new DuplicateStep({ step: yield* stepName(`closed[${number}]`) })

          const ended = yield* closed({ number, head, batchUrl })

          return ended._tag === 'Closed' ? [] : [{ number, head: ended.head }]
        })
      ),
      moved => new Superseded({ moved: moved.flat() })
    )
})

const updatesTitle = (count: number) => `Update ${count} ${count === 1 ? 'dependency' : 'dependencies'}`

/** The batch's ChangeRequest. Sweep works for no Task, so nothing is written back. */
const batchRequest = ({ summary, landing, head }: Verified, left: readonly Placed[]) => {
  const notVerified = notVerifiedSection(head)

  return {
    title: updatesTitle(landing.length),
    body: [
      summary,
      ...(notVerified === undefined ? [] : [notVerified]),
      supersedes,
      ...landing.map(supersededLine),
      ...(left.length === 0
        ? []
        : ['Left for a person:', ...left.map(update => `- !${update.number} ${update.title}: ${update.reason}`)])
    ].join('\n\n'),
    writeBack: false
  }
}

/** Tests the batch made verify skip are for a person to run before it lands. */
const landingOf = (changeRequestId: string, notRun: readonly string[], branch: string | undefined) => ({
  changeRequestId,
  merge: notRun.length === 0,
  ...(notRun.length === 0 ? undefined : { notRun }),
  ...(branch === undefined ? undefined : { branch })
})

type Placing = Pick<Output, 'landed' | 'left'>

const placing = (landing: readonly Landing[], left: readonly Placed[], moved: Superseded['moved'] = []): Placing => {
  const movedTo = new Map(moved.map(({ number, head }) => [number, head]))

  return {
    landed: landing.flatMap(({ number, title, url }) =>
      movedTo.has(number) ? [] : [{ number, title, url, reason: 'Verified in the batch' }]
    ),
    left: [
      ...left,
      ...landing.flatMap(({ number, title, url, head }) => {
        const pushed = movedTo.get(number)
        const reason = `The bot pushed ${pushed} after Sweep batched ${head}, so it stays open`

        return pushed === undefined ? [] : [{ number, title, url, reason }]
      })
    ]
  }
}

type Landed = { readonly status: string; readonly reason: string }

const heldSummary = ({ url }: ChangeRequestResult, held: string) =>
  `${url}, from an earlier Sweep, is still open, and another Run works its branch, so Sweep left it to that Run: ${held}`

const takenOnSummary = ({ url }: ChangeRequestResult, landed: Landed) =>
  `${url}, from an earlier Sweep, is still open; Sweep took it on instead of batching again: ${landed.status}. ${landed.reason}`

const landedSummary = ({ url }: ChangeRequestResult, { landed }: Placing) => `Landed ${landed.length} in ${url}`

const openSummary = ({ url }: ChangeRequestResult, landed: Landed) => `${url} is ${landed.status}: ${landed.reason}`

const batchHeading = ({ url }: ChangeRequestResult, landed: Landed) => `${url}: ${landed.status}. ${landed.reason}`

/** Stores the report, and gives the Output every end of a Sweep that has one shares. */
const ending = (
  status: Output['status'],
  summary: string,
  { landed, left }: Placing,
  more: { readonly changeRequest?: ChangeRequestResult; readonly heading?: string } = {}
) =>
  Effect.gen(function* () {
    const stored = yield* artifact('report', {
      kind: 'sweep_report',
      title: 'Sweep',
      text: reportText(landed, left, more.heading ?? summary)
    })

    return {
      status,
      summary,
      landed,
      left,
      reportArtifactId: stored.artifactId,
      ...(more.changeRequest === undefined ? undefined : { changeRequest: more.changeRequest })
    } satisfies Output
  })

/**
 * Gathers the dependency bot's open ChangeRequests, lands the safe ones together, and leaves the rest explained. Each
 * update is classified batch, alone or hold with a reason; a major version bump is never batched silently. The batch
 * is built from the bots' heads read again just before, verified, and fixed for a bounded number of rounds; an update
 * that still breaks drops out with its reason. One ChangeRequest names each update it supersedes and Conductor takes it
 * to merge once approved; then the superseded ChangeRequests are closed with a note.
 */
export default defineLoop({
  id: 'sweep',
  version: '2.3.0',
  intent: {
    goal: "Land the dependency bot's safe updates together in one verified ChangeRequest and explain each update it left out.",
    doneWhen: [
      "The Output's `status` is one of `nothing_to_sweep`, `reported`, `opened` and `landed`, and its `summary` says what the sweep did.",
      'Every update in `left` has a reason.'
    ]
  },
  title: 'Sweep',
  description: "Lands the dependency bot's safe updates together in one ChangeRequest and explains the rest.",
  input: Input,
  output: Output,
  agents: { assessor: 'investigator', implementer: 'implementer' },
  checkout: 'write',
  schedule: { rule: { frequency: 'weekly', daysOfWeek: [1], hour: 6, minute: 0 }, timezone: 'UTC' },
  capabilities: ['agent_work', 'verify', 'change_request', 'read_change_request', 'merge_change_request', 'ask'],
  calls: () => [conductor],
  run: input =>
    Effect.gen(function* () {
      const authors = input.authors ?? defaultAuthors
      const found = yield* listed({ authors })

      if (found._tag === 'NothingToSweep')
        return {
          status: 'nothing_to_sweep',
          summary: 'The bots have nothing open.',
          landed: [],
          left: []
        } satisfies Output

      if (found._tag === 'LeftOpen') {
        const { changeRequest, landing, notRun } = found

        const landed = yield* conducted('land', landingOf(changeRequest.id, notRun, input.branch)).pipe(
          Effect.catchTag('StepFailed', refused =>
            refused.code === 'task_branch_busy' ? Effect.succeed({ held: refused.reason }) : Effect.fail(refused)
          )
        )

        if ('held' in landed)
          return {
            status: 'opened',
            summary: heldSummary(changeRequest, landed.held),
            landed: [],
            left: [],
            changeRequest
          } satisfies Output

        const summary = takenOnSummary(changeRequest, landed)

        if (landed.status !== 'merged')
          return {
            ...(yield* ending('opened', summary, placing(landing, []), { changeRequest })),
            ...unlandedOutput(landed)
          } satisfies Output

        const { moved } = yield* superseded({ landing, batchUrl: changeRequest.url })

        return yield* ending('landed', summary, placing(landing, [], moved), { changeRequest })
      }

      const { updates } = found
      const assessment = yield* assessed({ updates })
      const held = notBatched(updates, assessment)

      const made = yield* batched({
        batch: toBatch(updates, assessment),
        authors,
        target: input.branch,
        maxFixRounds: input.maxFixRounds ?? 2
      })

      const left = [...held, ...made.left]

      if (made._tag === 'NothingLeft') return yield* ending('reported', made.reason, { landed: [], left })

      const { landing, head } = made
      const { changeRequest } = yield* opened(batchRequest(made, left))
      const landed = yield* conducted('land', landingOf(changeRequest.id, testsNotRunReasons(head), input.branch))
      const heading = batchHeading(changeRequest, landed)

      if (landed.status !== 'merged')
        return {
          ...(yield* ending('opened', openSummary(changeRequest, landed), placing(landing, left), {
            changeRequest,
            heading
          })),
          ...unlandedOutput(landed)
        } satisfies Output

      const { moved } = yield* superseded({ landing, batchUrl: changeRequest.url })
      const placed = placing(landing, left, moved)

      return yield* ending('landed', landedSummary(changeRequest, placed), placed, { changeRequest, heading })
    })
})
