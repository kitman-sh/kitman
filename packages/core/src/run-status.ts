import type { RunDisplay, RunQueuePlace } from './loop'
import { projectedStatusRoles, type RunProjectedStatus, type RunsAhead } from './projected-status'
import {
  firstSlotPlace,
  holdsRun,
  listedSummary,
  missingParts,
  runDisplayLabels,
  stepsOfWork,
  type RunDisplayInput
} from './run-display'
import { isReleaseRun, releaseShortfall } from './release-outcome'
import { withoutReferences } from './plain-references'
import { failureWords } from './run-failure-words'

export type RunStatusInput = RunDisplayInput & {
  /** Kitman would resume the Run now: a paused one goes on, a failed one retries its unfinished Steps. */
  readonly resumable: boolean
}

type Shown = Pick<RunProjectedStatus, 'reason' | 'action'> & { readonly facts?: Partial<RunProjectedStatus['facts']> }

const counted = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`

const ordinalSuffixes: Partial<Record<Intl.LDMLPluralRule, string>> = { one: 'st', two: 'nd', few: 'rd' }

const ordinalRules = new Intl.PluralRules('en', { type: 'ordinal' })

const ordinal = (position: number) => `${position}${ordinalSuffixes[ordinalRules.select(position)] ?? 'th'}`

const pluralOf = (word: string) => {
  if (/[^aeiou]y$/iu.test(word)) return `${word.slice(0, -1)}ies`

  return /(?:s|x|z|ch|sh)$/iu.test(word) ? `${word}es` : `${word}s`
}

/** "2 Builds", or "2 Fix CI Runs" for a title that is more than one word. */
const runsOf = ({ loop: { title }, runs }: RunsAhead) =>
  /^\p{L}+$/u.test(title) ? counted(runs, title, pluralOf(title)) : counted(runs, `${title} Run`, `${title} Runs`)

const placeWords = ({ position, ahead = [], unseenWork }: RunQueuePlace) => {
  const named = ahead.length === 1 || ahead.length === 2
  const behind = named ? ahead.map(runsOf).join(' and ') : counted(position - 1, 'Run', 'Runs')
  const place = position === 1 ? '1st in line' : `${ordinal(position)}, behind ${behind}`

  return unseenWork === true ? `${place} among the Runs you can see` : place
}

/** What holds the work whatever its place, which its place would hide. */
const holdWords = (place: RunQueuePlace) => {
  if (place.unrunnable !== undefined) return 'No online Runner can run it'

  if (place.quotaUntil !== undefined) return 'Waiting for model quota to reset'

  if (place.updating !== undefined) return 'Waiting for a Runner to update'

  if (place.diskLow !== undefined) return 'Waiting for disk space on a Runner'

  return place.hostPressure === undefined ? undefined : 'Waiting for a busy Runner'
}

const queued = (input: RunStatusInput): Shown => {
  const place = firstSlotPlace(input)
  const inTurn = input.waiting.some(entry => entry.kind === 'claim')
  const placed = place === undefined ? undefined : (holdWords(place) ?? placeWords(place))
  const reason = inTurn ? 'Waiting for its turn' : placed

  return {
    ...(reason === undefined ? undefined : { reason }),
    ...(place === undefined
      ? undefined
      : {
          facts: {
            queuePlace: place.position,
            ...(place.ahead === undefined ? undefined : { ahead: place.ahead }),
            ...(place.unseenWork === undefined ? undefined : { unseenWork: place.unseenWork })
          }
        })
  }
}

/** The nested Steps and Child Runs a failure passed through, whose names only a developer can read. */
const failedThrough =
  /^(?:(?:Child Run of "[^"]*" for )?Step "[^"]*" (?:failed|needs a decision nobody may be asked):\s+)+/u

const leadingCode = /^[a-z]+(?:_[a-z]+)+:\s+/u

/** A code such as `gate_failed`, or a Step's journal name, alone or after "Step". */
const developerWords = /(?:^|\s)["'`]?[a-z]+(?:_[a-z\d]+)+(?![\w/-])|^\S*\w\/\w\S*$|\bStep\s+"?[^\s"]*\w[/:]\w/u

/** A failure as a person reads it; none when only a developer could. */
const failureReason = (summary: string) => {
  const [line = ''] = (failureWords(withoutReferences(summary)) ?? '').split('\n')
  const first = listedSummary(line.replace(failedThrough, '').replace(leadingCode, ''))

  return first === '' || developerWords.test(first) ? undefined : first
}

/** What the open Question asks, without the context below its first line or any reference a person cannot read. */
const askedReason = ({ questions, questionsBelow = [] }: RunStatusInput) => {
  const asked =
    questions.find(question => question.status === 'open' && holdsRun(question)) ??
    questionsBelow.find(({ question }) => holdsRun(question))?.question

  const first = withoutReferences(asked?.prompt ?? '')
    .split('\n')
    .find(line => /\p{L}/u.test(line))

  return first === undefined ? undefined : listedSummary(first)
}

const reasoned = (reason: string | undefined, action?: RunProjectedStatus['action']): Shown => ({
  ...(reason === undefined ? undefined : { reason }),
  ...(action === undefined ? undefined : { action })
})

/** Every attempt after a Step's first; a retry of the whole Run counts once when none of its Steps ran again. */
const retriesOf = (input: RunStatusInput) =>
  Math.max(
    stepsOfWork(input).reduce((retries, step) => retries + Math.max(0, step.attempts.length - 1), 0),
    input.run.retriedBy === undefined ? 0 : 1
  )

const partial = (input: RunStatusInput): Shown => {
  const missing = missingParts(input).length
  const unpublished = missing === 1 && isReleaseRun(input.run) && releaseShortfall(input.run.output) !== undefined

  return {
    reason: unpublished ? 'It published no Release' : `${counted(missing, 'part', 'parts')} missing`,
    facts: { missing }
  }
}

const shownAs = (input: RunStatusInput, { state, summary }: RunDisplay, retries: number): Shown => {
  switch (state) {
    case 'queued':
      return queued(input)
    case 'running':
    case 'stopped':
      return {}
    case 'paused':
      return reasoned(undefined, input.resumable ? { kind: 'resume' } : undefined)
    case 'needs_you':
      return reasoned(askedReason(input), { kind: 'answer' })
    case 'blocked':
      return { reason: 'No eligible Runner is online' }
    case 'failed':
      return reasoned(
        summary === undefined ? undefined : failureReason(summary),
        input.resumable ? { kind: 'retry' } : undefined
      )
    case 'succeeded':
      return reasoned(retries === 0 ? undefined : counted(retries, 'retry', 'retries'))
    case 'partial':
      return partial(input)
  }
}

/** A Run's projected status: the display state `runDisplay` gives it, entered at `since` (ADR-0144). */
export const projectRunStatus = (
  input: RunStatusInput,
  display: RunDisplay,
  since: string | null
): RunProjectedStatus => {
  const retries = retriesOf(input)
  const { facts, ...shown } = shownAs(input, display, retries)

  return {
    entity: 'run',
    kind: display.state,
    role: projectedStatusRoles.run[display.state],
    word: runDisplayLabels[display.state],
    ...shown,
    since,
    facts: { retries, ...facts }
  }
}
