import {
  agent,
  approveChangeRequest,
  artifact,
  ask,
  call,
  comment,
  defineLoop,
  type CalledLoop,
  AgentFinding,
  Finding,
  findingId,
  FindingFate,
  findingFates,
  isBlocking,
  isObserved,
  Basis,
  LoopOutcome,
  MergedFinding,
  mergeFindings,
  Rebuttal,
  RebuttalVerdict,
  pipelineStatus,
  resolveRevisions,
  ResolvedDeliveryTarget,
  ReviewRoleInput,
  ReviewRoleOutput,
  runContext,
  type RunContext,
  ScopeJudgement,
  settleRound,
  Severity,
  similar,
  type SimilarFilter,
  type SimilarItem,
  step
} from '@kitman-sh/sdk/loop'
import type * as Arr from 'effect/Array'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import * as Struct from 'effect/Struct'
import * as Tuple from 'effect/Tuple'
import build, { BuildInput, BuildOutput } from './build'
import { isNothingToDo, type NothingToDo } from './build-schemas'
import { landingTierOf, verifyHead } from './change-request-body'
import { decisionTable } from './decision-table'
import { DeliveryFields, ownDeliveryTarget } from './delivery'
import { caseOf, inCase, listedCases, numberedCases, OutOfScopeFinding, outOfScopeCase } from './out-of-scope'
import { type CriterionDisposition, ReviewedScope } from './reviewed-scope'
import { splitOffTo, taskSplitAskedField, taskSplitField } from './task-split'
import { FindingDetail, OneSentence, ShortStatement } from './text-limits'

/** Build, by its schemas: the module imports this one, so its definition is not ready when this one loads. */
const buildLoop = () => ({ id: 'build', input: BuildInput, output: BuildOutput })

/** A reviewer: its role in the Loop's `agents`, its skill, and what it looks for when that skill is not installed. */
export const ReviewSeat = Schema.Struct({
  name: Schema.String.annotate({ description: "The seat's role in `agents`, which names its findings." }),
  skill: Schema.String,
  focus: Schema.String
})

export type ReviewSeat = typeof ReviewSeat.Type

export const reviewSeats: Arr.NonEmptyReadonlyArray<ReviewSeat> = [
  {
    name: 'code-review',
    skill: 'code-review',
    focus:
      "Review along two axes: Standards (does the change follow the repository's documented conventions?) and Spec (does it do what was asked?)."
  },
  {
    name: 'quality',
    skill: 'code-review-and-quality',
    focus: 'Review across correctness, readability, architecture, security and performance.'
  }
]

/** The seats a Review asks; a fork adds one, or replaces one by its name, with `Layer.succeed` in `provide`. */
export const ReviewSeats = Context.Reference<Arr.NonEmptyReadonlyArray<ReviewSeat>>(
  '@kitman-sh/software-engineering/ReviewSeats',
  { defaultValue: () => reviewSeats }
)

/**
 * The seats, one a name, the last of a name winning, as a seat's name keys its visit and its findings. A fix the scope
 * seat alone reviews, when the panel has it.
 */
const panelFor = (input: typeof Input.Type) =>
  Effect.map(Effect.service(ReviewSeats), seats => {
    const named = [...new Map(seats.map(seat => [seat.name, seat])).values()]
    const scoping = named.filter(seat => seat.name === scopeSeat)

    return fixRound(input) && scoping.length > 0 ? scoping : named
  })

/** The seat that judges the Task's scope, and the only one that reviews a fix. */
const scopeSeat = 'code-review'

const choices = ['Post to the ChangeRequest', 'Fix here', 'Build from it', 'Done'] as const

const nextChoiceId = {
  'Post to the ChangeRequest': 'post',
  'Fix here': 'fix_here',
  'Build from it': 'build_from_it',
  Done: 'done'
} as const satisfies Record<(typeof choices)[number], string>

type NextOptionId = (typeof nextChoiceId)[keyof typeof nextChoiceId]

const nextChoiceOf = (id: NextOptionId): (typeof choices)[number] => {
  switch (id) {
    case 'post':
      return 'Post to the ChangeRequest'
    case 'fix_here':
      return 'Fix here'
    case 'build_from_it':
      return 'Build from it'
    case 'done':
      return 'Done'
  }
}

const Input = Schema.Struct({
  ...ReviewRoleInput.fields,
  changeRequestId: Schema.optional(Schema.String).annotate({
    description:
      "Reviews this ChangeRequest, then asks what next: posting, fixing and building are each the user's call."
  }),
  deliveredBy: Schema.optional(Schema.String).annotate({
    description:
      "With `base` and `head`, the ChangeRequest the change delivers: Kitman gives its Task's Out of scope list only if that ChangeRequest delivers the Task."
  }),
  base: Schema.optional(Schema.String).annotate({
    description:
      'With `head`, reviews `git diff base...head` instead of a ChangeRequest, and only returns the findings.'
  }),
  head: Schema.optional(Schema.String).annotate({ description: 'With `base`, the head of the change to review.' }),
  files: Schema.optional(Schema.Array(Schema.String)).annotate({
    description:
      'With `base` and `head`, reviews only these files of the change, such as the conflicts a catch-up merge settled; the rest was approved before. A review of a fix counts whatever changed in them since as the fix. It judges no scope and approves nothing itself.'
  }),
  since: Schema.optional(Schema.String).annotate({
    description:
      "With `files`, also reviews everything in `git diff since..head`, such as a fix made after the files' review; in a review of a fix, only where the fix starts when `reviewed` does not say."
  }),
  approved: Schema.optional(Schema.String).annotate({
    description:
      'With `base` and `head`, the last approved head: reviews only what the change gained or lost since then, or only the fix in a review of one, judges no scope, and keeps findings about code that head already had apart, where they do not block.'
  }),
  rebuttals: Schema.optional(Schema.Array(Rebuttal)).annotate({
    description: "The implementer's rebuttals of the last round's findings, for the panel to judge."
  }),
  outcome: Schema.optional(LoopOutcome).annotate({ description: 'The Outcome the change must prove.' }),
  round: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))).annotate({
    description: 'The Loop round this review belongs to, passed to each seat agent Step.'
  }),
  claims: Schema.optional(Schema.Array(Schema.String)).annotate({
    description: 'What the implementer claims it built, for the scope seat to check.'
  }),
  earlier: Schema.optional(Schema.Array(MergedFinding)).annotate({
    description: "An earlier review's open findings: each is checked as fixed, changed or still there, keeping its id."
  }),
  reviewed: Schema.optional(Schema.String).annotate({
    description:
      'The head an earlier review of this change read. With it or `earlier`, only the `code-review` seat runs, on the fix, as `git diff reviewed..head`, and a new finding outside the fix blocks only as a blocker.'
  }),
  scope: Schema.optional(ReviewedScope).annotate({
    description: "In a review of a fix, the earlier review's scope judgement: what it found unmet is judged again."
  }),
  failing: Schema.optional(Schema.Array(Schema.String)).annotate({
    description:
      'The checks that fail on this head and are not known to fail on the base, which the implementer is already told.'
  }),
  verifying: Schema.optional(Schema.Boolean).annotate({
    description:
      "The caller verifies this head beside the review and gives the implementer what fails, so the reviewers are told the checks' results are not in."
  }),
  notRun: Schema.optional(Schema.Array(Schema.String)).annotate({
    description: "Why each head test verify never ran is unverified; a ChangeRequest's head is verified here too."
  }),
  outOfScopeFindings: Schema.optional(Schema.Array(OutOfScopeFinding)).annotate({
    description:
      "Earlier reviews' findings kept apart as out of scope; one whose case the Task no longer lists is open again."
  }),
  unmetCriteria: Schema.optional(Schema.Array(Schema.String)).annotate({
    description: 'The acceptance criteria the implementer answered not met, in its words, for the scope seat to judge.'
  }),
  metCriteria: Schema.optional(Schema.Array(Schema.String)).annotate({
    description:
      "The other acceptance criteria, in the implementer's words, numbered after those so the scope seat can name one it finds not done."
  }),
  afterMergeCriteria: Schema.optional(Schema.Array(Schema.String)).annotate({
    description:
      'The criteria the implementer answered can only be seen once merged, in its words, numbered after the met ones.'
  }),
  taskCriteria: Schema.optional(Schema.Array(Schema.String)).annotate({
    description:
      "The Task's acceptance criteria, the only lines a finding may cite as a criterion or the scope may hold unmet; Kitman sets it when the Run starts, and leaves it out when it cannot tell them."
  }),
  taskOutOfScope: Schema.optional(Schema.Array(Schema.String)).annotate({
    description:
      "The Task's Out of scope list, the only cases a finding or unmet part may be waived for; Kitman sets it when the Run starts."
  }),
  taskSplit: taskSplitField,
  taskSplitAsked: taskSplitAskedField,
  unsplitCriteria: Schema.optional(Schema.Array(Schema.String)).annotate({
    description:
      'The acceptance criteria the implementer answered split that no Task took, numbered first for the scope seat to judge in every review; only a met judgement settles one.'
  }),
  criteriaEdited: Schema.optional(Schema.Boolean).annotate({
    description:
      "A person edited the Task's acceptance criteria since the implementer answered them or the earlier review judged them: the reviewers judge them as the Task in their brief has them."
  }),
  next: Schema.optional(Schema.Literals(choices)).annotate({
    description: "What to do after a ChangeRequest's review without asking; Done when nobody answers."
  }),
  ...DeliveryFields
})

const FollowUpStatus = Schema.Literals(['fixed', 'changed', 'still_there'])

const FollowUp = Schema.Struct({ id: Schema.String, status: FollowUpStatus })

const SeatFollowUp = Schema.Struct({
  ...FollowUp.fields,
  /** The problem's severity now, when it is not fixed and the fix changed it. */
  severity: Schema.optional(Severity),
  /** Why it still blocks, when it is not fixed and is a blocker or major. */
  basis: Schema.optionalKey(Basis),
  cites: Schema.optionalKey(Schema.String),
  ...outOfScopeCase
})

const seatMarks = {
  /** In a review since an approved head: the problem is in code the change already had there. */
  approvedCode: Schema.optional(Schema.Boolean),
  /** The rule or check it breaks, worded alike for every finding that breaks it. */
  rule: Schema.optional(OneSentence),
  /** The sibling cases of that rule the seat checked and found fine. */
  checked: Schema.optional(Schema.Array(ShortStatement)),
  /** In a review of a fix: the problem is outside the fix and the code it touches. */
  outsideFix: Schema.optional(Schema.Boolean),
  ...outOfScopeCase
}

/** What an agent seat may give, which holds no `observed` basis. */
const SeatFinding = AgentFinding.mapMembers(Tuple.map(Schema.fieldsAssign({ ...seatMarks, detail: FindingDetail })))

/** What the panel merges: the seats' findings, and those the program gives itself. */
const PanelFinding = Finding.mapMembers(Tuple.map(Schema.fieldsAssign(seatMarks)))

type PanelFinding = typeof PanelFinding.Type

const isText = Schema.is(Schema.String)

const SeatUnmet = Schema.Union([
  Schema.String,
  Schema.Struct({
    part: Schema.String,
    /** The numbered criterion it is, which its number's judgement in `criteria` settles. */
    criterion: Schema.optional(Schema.Int),
    /** The Task's acceptance criterion it is, copied from the list Kitman gives. */
    quotes: Schema.optional(Schema.String),
    ...outOfScopeCase
  })
])

const collapsed = (text: string) => text.trim().replaceAll(/\s+/gu, ' ')

/** The criteria a text names: the one it equals once trimmed, else each it equals with whitespace collapsed. */
export const criteriaNamed = (text: string, criteria: readonly string[]): readonly string[] => {
  const exact = criteria.find(criterion => criterion.trim() === text.trim())

  if (exact !== undefined) return [exact]

  return [...new Set(criteria.filter(criterion => collapsed(criterion) === collapsed(text)))]
}

type Based = { readonly basis: Basis; readonly cites: string }

/**
 * A basis that counts, with a criterion cited in its own words; undefined when it gives none that counts. A defect
 * judged on a Surface needs a rule, such as its guide's.
 */
const basedOn = (
  entry: Pick<AgentFinding, 'basis' | 'cites' | 'subject'>,
  criteria: readonly string[],
  moved: ReadonlySet<string> = new Set()
): Based | undefined => {
  const { basis, cites, subject } = entry

  if (basis === undefined || cites === undefined || cites.trim() === '') return undefined

  if (subject !== undefined && basis !== 'rule') return undefined

  if (basis !== 'criterion') return { basis, cites }
  // A criterion that moved to another Task is none of this change's.
  const [named] = criteriaNamed(cites, criteria).filter(criterion => !moved.has(criterion.trim()))

  return named === undefined ? undefined : { basis, cites: named }
}

/** A seat's blocker or major without a basis that counts is a minor with its detail; what the program observed counts. */
export const groundedSeat = (
  finding: PanelFinding,
  criteria: readonly string[],
  moved: ReadonlySet<string>
): PanelFinding => {
  if (!isBlocking(finding) || isObserved(finding)) return finding
  const { basis: _, cites: _cites, ...plain } = finding
  const based = basedOn(finding, criteria, moved)

  return based === undefined ? { ...plain, severity: 'minor' } : { ...plain, ...based }
}

const SeatScope = Schema.Struct({
  ...ScopeJudgement.fields,
  unmet: Schema.Array(SeatUnmet),
  reported: Schema.optional(Schema.Array(Schema.String)),
  /** Each of the implementer's unmet criteria, by number: met now, or why not. */
  criteria: Schema.optional(
    Schema.Array(
      Schema.Struct({
        criterion: Schema.Int,
        met: Schema.optional(Schema.Boolean),
        /** A criterion answered after merge: the change contains what makes it true once merged. */
        afterMerge: Schema.optional(Schema.Boolean),
        /** An answer under Answers so far put it out of scope. */
        reported: Schema.optional(Schema.Boolean),
        ...outOfScopeCase
      })
    )
  )
})

type OutOfScopeParts = NonNullable<ReviewedScope['outOfScope']>

/** A waiver, by number or in `reported`, settles no after-merge criterion and is a second judgement beside one that does. */
const afterMergeDisposition = (
  criterion: string,
  entry: NonNullable<(typeof SeatScope.Type)['criteria']>[number],
  item: string | undefined,
  reportedApart: boolean
): CriterionDisposition => {
  const judgements = [
    entry.met === true,
    entry.afterMerge === true,
    entry.reported === true,
    item !== undefined,
    reportedApart
  ]

  if (judgements.filter(Boolean).length !== 1) return { criterion, status: 'open' }

  return entry.met === true
    ? { criterion, status: 'met' }
    : entry.afterMerge === true
      ? { criterion, status: 'after_merge' }
      : { criterion, status: 'open' }
}

/** Each numbered criterion in its exact words, so Build knows which answer it settles; one judged two ways is open. */
const dispositionsOf = (
  judged: NonNullable<(typeof SeatScope.Type)['criteria']>,
  cases: readonly string[],
  unmetCriteria: readonly string[],
  reportedByAnswer: readonly string[],
  afterMergeCriteria: readonly string[]
): readonly CriterionDisposition[] => {
  const byCriterion = new Map<string, CriterionDisposition>()

  for (const entry of judged) {
    const criterion = unmetCriteria[entry.criterion - 1]

    const confirms = entry.afterMerge === true

    // A confirmation of a criterion not answered after merge is ignored, so the entry judges nothing.
    if (criterion === undefined || (confirms && !afterMergeCriteria.includes(criterion))) continue
    const item = caseOf(cases, entry)

    const disposition: CriterionDisposition = afterMergeCriteria.includes(criterion)
      ? afterMergeDisposition(criterion, entry, item, reportedByAnswer.includes(criterion))
      : entry.met === true
        ? { criterion, status: 'met' }
        : entry.reported === true || (item === undefined && reportedByAnswer.includes(criterion))
          ? { criterion, status: 'reported' }
          : item === undefined
            ? { criterion, status: 'open' }
            : { criterion, status: 'out_of_scope', item }

    const known = byCriterion.get(criterion)

    byCriterion.set(
      criterion,
      known === undefined || JSON.stringify(known) === JSON.stringify(disposition)
        ? disposition
        : { criterion, status: 'open' }
    )
  }

  return [...byCriterion.values()]
}

/** Met when nothing is unmet but what this review found out of scope, so a waived criterion or case never blocks. */
const agreedScope = (
  { unmet, criteria = [], reported: seatReported = [], ...scope }: typeof SeatScope.Type,
  cases: readonly string[],
  numberedCriteria: readonly string[],
  earlier: OutOfScopeParts,
  afterMergeCriteria: readonly string[],
  taskCriteria: readonly string[] | undefined
): ReviewedScope => {
  const given = unmet.flatMap(entry => {
    if (isText(entry)) return [{ part: entry, item: undefined }]
    const item = caseOf(cases, entry)
    const numbered = entry.criterion === undefined ? undefined : numberedCriteria[entry.criterion - 1]

    if (numbered !== undefined) return [{ part: numbered, item }]

    const quoted =
      entry.quotes === undefined || taskCriteria === undefined ? [] : criteriaNamed(entry.quotes, taskCriteria)

    return quoted.length === 0 ? [{ part: entry.part, item }] : quoted.map(part => ({ part, item }))
  })

  const numbered = new Set(numberedCriteria)
  const parts = given.filter(({ part }) => !numbered.has(part))
  const judgedByNumber = dispositionsOf(criteria, cases, numberedCriteria, seatReported, afterMergeCriteria)
  const named = given.filter(({ part }) => numbered.has(part))

  const reportedAfterMerge = [...new Set(seatReported)].filter(
    part =>
      afterMergeCriteria.includes(part) &&
      !judgedByNumber.some(entry => entry.criterion === part) &&
      !named.some(entry => entry.part === part)
  )

  // A numbered criterion's number wins over a line in `unmet` naming it, unless the two disagree on whether it is done.
  const dispositions = [
    ...judgedByNumber.map(entry =>
      (entry.status === 'met' || entry.status === 'after_merge') && named.some(({ part }) => part === entry.criterion)
        ? { criterion: entry.criterion, status: 'open' as const }
        : entry
    ),
    ...named.flatMap(({ part, item }, index): readonly CriterionDisposition[] =>
      judgedByNumber.some(entry => entry.criterion === part) || named.findIndex(other => other.part === part) !== index
        ? []
        : named.filter(other => other.part === part).every(other => other.item === item) && item !== undefined
          ? [{ criterion: part, status: 'out_of_scope', item }]
          : [{ criterion: part, status: 'open' }]
    ),
    ...reportedAfterMerge.map((criterion): CriterionDisposition => ({ criterion, status: 'open' }))
  ]

  const criteriaApart = dispositions.flatMap(({ criterion, item }) =>
    item === undefined ? [] : [{ part: criterion, item }]
  )

  const marked = [...parts.flatMap(({ part, item }) => (item === undefined ? [] : [{ part, item }])), ...criteriaApart]
  const waivedParts = new Set(marked.map(entry => entry.part))

  const left = [
    ...new Set([
      ...parts.flatMap(({ part }) => (waivedParts.has(part) ? [] : [part])),
      ...dispositions.flatMap(entry => (entry.status === 'open' ? [entry.criterion] : []))
    ])
  ]

  const judgedAgain = new Set([...waivedParts, ...left, ...dispositions.map(entry => entry.criterion)])
  const kept = earlier.filter(({ part }) => !judgedAgain.has(part))
  const outOfScope = [...kept, ...marked]
  const byAnswer = dispositions.flatMap(entry => (entry.status === 'reported' ? [entry.criterion] : []))
  const judgedOtherwise = new Set(dispositions.flatMap(entry => (entry.status === 'reported' ? [] : [entry.criterion])))

  // A report of a criterion this review judged by its number another way justifies nothing.
  const reported = [...new Set([...seatReported, ...byAnswer])].filter(
    part => !left.includes(part) && !judgedOtherwise.has(part)
  )

  const waived = reported.length + marked.length
  // Without a list, a seat that names an unmet part but calls the scope met is taken at its word, as before.
  const strict = cases.length > 0 || unmet.some(entry => !isText(entry))

  return {
    ...scope,
    ...(reported.length === 0 ? undefined : { reported }),
    unmet: left,
    met: left.length === 0 ? scope.met || waived > 0 : scope.met && !strict,
    ...(outOfScope.length === 0 ? undefined : { outOfScope }),
    ...(dispositions.length === 0 ? undefined : { criteria: dispositions })
  }
}

/** The criteria of `unmetCriteria` this review neither judged nor kept reported or apart. */
const unjudgedOf = (scope: ReviewedScope | undefined, unmetCriteria: readonly string[]) => {
  const settled = new Set([
    ...(scope?.criteria ?? []).map(entry => entry.criterion),
    ...(scope?.outOfScope ?? []).map(entry => entry.part),
    ...(scope?.reported ?? []),
    ...(scope?.unmet ?? [])
  ])

  return unmetCriteria.filter(criterion => !settled.has(criterion))
}

/** A numbered criterion this review neither judged nor kept reported or apart is unmet, so no review passes without judging it. */
const withUnjudged = (
  scope: ReviewedScope | undefined,
  unmetCriteria: readonly string[]
): ReviewedScope | undefined => {
  const unjudged = unjudgedOf(scope, unmetCriteria)

  return unjudged.length === 0 ? scope : { ...scope, met: false, unmet: [...(scope?.unmet ?? []), ...unjudged] }
}

/** This review's judgement, or the earlier one when it gave none. What was reported or out of scope stays so unless it is unmet now. */
const carriedScope = (
  judged: typeof SeatScope.Type | undefined,
  earlier: ReviewedScope | undefined,
  cases: readonly string[],
  numberedCriteria: readonly string[],
  afterMergeCriteria: readonly string[],
  taskCriteria: readonly string[] | undefined
): ReviewedScope | undefined => {
  if (judged === undefined) {
    if (earlier === undefined) return undefined
    const { criteria: _, ...carried } = earlier

    return carried
  }

  const scope = agreedScope(
    judged,
    cases,
    numberedCriteria,
    earlier?.outOfScope ?? [],
    afterMergeCriteria,
    taskCriteria
  )

  const judgedOtherwise = new Set(
    (scope.criteria ?? []).flatMap(entry => (entry.status === 'reported' ? [] : [entry.criterion]))
  )

  const reported = [...new Set([...(earlier?.reported ?? []), ...(scope.reported ?? [])])].filter(
    item => !scope.unmet.includes(item) && !judgedOtherwise.has(item)
  )

  if (earlier === undefined) return scope
  const { reported: _, ...rest } = scope

  return {
    ...rest,
    ...(reported.length === 0 ? undefined : { reported }),
    ...(earlier.afterMerge === undefined ? undefined : { afterMerge: earlier.afterMerge })
  }
}

/** A criterion answered after merge is never reported or out of scope. */
const withAfterMerge = (
  scope: ReviewedScope | undefined,
  afterMergeCriteria: readonly string[]
): ReviewedScope | undefined => {
  if (afterMergeCriteria.length === 0 && scope?.afterMerge === undefined) return scope
  const criteria = scope?.criteria ?? []
  const unmet = scope?.unmet ?? []
  const statusOf = (criterion: string) => criteria.find(entry => entry.criterion === criterion)?.status

  const confirmed = afterMergeCriteria.filter(criterion =>
    unmet.includes(criterion)
      ? false
      : statusOf(criterion) === undefined
        ? (scope?.afterMerge ?? []).includes(criterion)
        : statusOf(criterion) === 'after_merge'
  )

  const open = afterMergeCriteria.filter(criterion => !confirmed.includes(criterion) && statusOf(criterion) !== 'met')
  const { afterMerge: _, ...rest } = scope ?? { met: false, unmet: [] }
  const reported = (rest.reported ?? []).filter(item => !afterMergeCriteria.includes(item))
  const outOfScope = (rest.outOfScope ?? []).filter(({ part }) => !afterMergeCriteria.includes(part))

  const dispositions = [
    ...criteria.map(entry =>
      open.includes(entry.criterion) ? { criterion: entry.criterion, status: 'open' as const } : entry
    ),
    ...open.flatMap(criterion => (statusOf(criterion) === undefined ? [{ criterion, status: 'open' as const }] : []))
  ]

  const { reported: _reported, outOfScope: _outOfScope, criteria: _criteria, ...judged } = rest

  return {
    ...judged,
    ...(open.length === 0 ? undefined : { met: false, unmet: [...new Set([...unmet, ...open])] }),
    ...(reported.length === 0 ? undefined : { reported }),
    ...(outOfScope.length === 0 ? undefined : { outOfScope }),
    ...(dispositions.length === 0 ? undefined : { criteria: dispositions }),
    ...(confirmed.length === 0 ? undefined : { afterMerge: confirmed })
  }
}

/**
 * Only the Review's criteria stay unmet; every other line is a gap. With `taskCriteria`, a numbered line that is none of
 * them is a gap unless judged met, and holds nothing.
 */
const withGaps = (
  scope: ReviewedScope | undefined,
  criteria: readonly string[],
  numbered: readonly string[],
  given: boolean
): ReviewedScope | undefined => {
  if (scope === undefined) return undefined
  const isCriterion = (line: string) => criteriaNamed(line, criteria).length > 0
  const statusOf = (line: string) => scope.criteria?.find(entry => entry.criterion === line)?.status
  const numberedGaps = given ? numbered.filter(line => !isCriterion(line) && statusOf(line) !== 'met') : []
  const moved = scope.unmet.filter(line => !isCriterion(line))
  const gaps = [...new Set([...(scope.gaps ?? []), ...moved, ...numberedGaps])]

  if (gaps.length === 0) return scope
  const unmet = scope.unmet.filter(isCriterion)
  const isGap = (line: string) => numberedGaps.includes(line)
  const reported = (scope.reported ?? []).filter(line => !isGap(line))
  const outOfScope = (scope.outOfScope ?? []).filter(({ part }) => !isGap(part))
  const afterMerge = (scope.afterMerge ?? []).filter(line => !isGap(line))

  const dispositions: readonly CriterionDisposition[] = [
    ...(scope.criteria ?? []).map(entry =>
      isGap(entry.criterion) ? { criterion: entry.criterion, status: 'gap' as const } : entry
    ),
    ...numberedGaps.flatMap(criterion =>
      statusOf(criterion) === undefined ? [{ criterion, status: 'gap' as const }] : []
    )
  ]

  const { reported: _, outOfScope: _outOfScope, afterMerge: _afterMerge, criteria: _criteria, ...rest } = scope

  return {
    ...rest,
    unmet,
    met: unmet.length === 0 ? given || scope.met || moved.length > 0 || scope.unmet.some(isGap) : scope.met,
    ...(reported.length === 0 ? undefined : { reported }),
    ...(outOfScope.length === 0 ? undefined : { outOfScope }),
    ...(dispositions.length === 0 ? undefined : { criteria: dispositions }),
    ...(afterMerge.length === 0 ? undefined : { afterMerge }),
    gaps
  }
}

export const SeatOutput = Schema.Struct({
  /** One sentence: can it merge, and what matters most. */
  summary: OneSentence,
  findings: Schema.Array(SeatFinding),
  verdicts: Schema.optional(Schema.Array(RebuttalVerdict)),
  scope: Schema.optional(SeatScope),
  followUps: Schema.optional(Schema.Array(SeatFollowUp))
})

/** A seat's review as the panel merges it; the program's own findings may be `observed`. */
const PanelOutput = Schema.Struct({ ...SeatOutput.fields, findings: Schema.Array(PanelFinding) })

const ApprovedFinding = MergedFinding.mapMembers(
  Tuple.map(
    Schema.fieldsAssign({ item: Schema.optionalKey(Schema.String), problem: Schema.optionalKey(Schema.String) })
  )
)

type ApprovedFinding = typeof ApprovedFinding.Type

/** How a current review finding relates to an earlier finding in the same repository. */
export const EarlierVerdict = Schema.Literals(['duplicate_of', 'related', 'distinct'])

export type EarlierVerdict = typeof EarlierVerdict.Type

/** The earlier-finding attribution stored and posted for a marked finding (never read by blocking or approval). */
export const EarlierFindingMark = Schema.Struct({
  findingRef: Schema.String,
  verdict: EarlierVerdict,
  link: Schema.String,
  fate: FindingFate
})

export type EarlierFindingMark = typeof EarlierFindingMark.Type

export type FindingWithCandidates = {
  readonly finding: MergedFinding
  readonly candidates: readonly SimilarItem[]
}

/**
 * Builds the `earlier-findings` output schema restricting each finding's `findingRef` strictly to the candidate
 * references returned by `similar()` for that finding.
 */
type EarlierMatchFields = Record<
  string,
  Schema.optionalKey<
    Schema.Struct<{
      readonly findingRef: Schema.Literals<readonly string[]>
      readonly verdict: typeof EarlierVerdict
    }>
  >
>

/**
 * Builds the `earlier-findings` output schema restricting each finding's `findingRef` strictly to the candidate
 * references returned by `similar()` for that finding.
 */
export const earlierFindingsOutputSchema = (withCandidates: readonly FindingWithCandidates[]) => {
  const fields: EarlierMatchFields = {}

  for (const { finding, candidates } of withCandidates) {
    const refs = [...new Set(candidates.map(candidate => candidate.id))]

    if (refs.length === 0) continue

    fields[finding.id] = Schema.optionalKey(
      Schema.Struct({
        findingRef: Schema.Literals(refs),
        verdict: EarlierVerdict
      })
    )
  }

  return Schema.Struct(fields)
}

const earlierFindingsPrompt = (withCandidates: readonly FindingWithCandidates[]) =>
  [
    "Compare each current review finding below against the earlier findings returned from this repository. For each finding id where a candidate matches, return `{ findingRef, verdict }` under that finding id key, where `findingRef` is one of that finding's listed candidate refs and `verdict` is `duplicate_of`, `related`, or `distinct`. Leave a finding out if none applies.",
    ...withCandidates.map(({ finding, candidates }) =>
      [
        `Finding \`${finding.id}\` (${finding.severity}): ${finding.detail}`,
        'Candidates:',
        ...candidates.map(candidate => `- ref: \`${candidate.id}\` — ${candidate.title} (${candidate.link})`)
      ].join('\n')
    )
  ].join('\n\n')

const contextField = <K extends keyof RunContext>(context: RunContext, key: K): RunContext[K] | undefined =>
  Object.prototype.propertyIsEnumerable.call(context, key) ? context[key] : undefined

const earlierFindingMarks = (input: {
  readonly findings: readonly MergedFinding[]
  readonly repoBindingId: string | undefined
  readonly excludeRootRunId: string | undefined
}) =>
  Effect.gen(function* () {
    const marks = new Map<string, EarlierFindingMark>()

    if (input.repoBindingId === undefined || input.findings.length === 0) return marks

    const filter: SimilarFilter = {
      repoBindingId: input.repoBindingId,
      ...(input.excludeRootRunId === undefined ? undefined : { excludeRootRunId: input.excludeRootRunId })
    }

    const emptyCandidates: readonly SimilarItem[] = []

    const candidateLists = yield* Effect.forEach(
      input.findings,
      (finding, index) =>
        similar(`similar-finding-${index + 1}`, {
          scope: 'workspace',
          to: { text: finding.detail },
          kinds: ['review_finding'],
          filter
        }).pipe(
          Effect.map(result => ({
            finding,
            candidates: result.items.filter(item => item.kind === 'review_finding')
          })),
          Effect.catchTag('StepFailed', () => Effect.succeed({ finding, candidates: emptyCandidates }))
        ),
      { concurrency: 'unbounded' }
    )

    const withCandidates = candidateLists.filter(entry => entry.candidates.length > 0)

    if (withCandidates.length === 0) return marks

    const matched = yield* agent(scopeSeat)('earlier-findings', {
      prompt: earlierFindingsPrompt(withCandidates),
      output: earlierFindingsOutputSchema(withCandidates)
    }).pipe(
      Effect.catchTags({
        StepFailed: () => Effect.undefined,
        OutputInvalid: () => Effect.undefined
      })
    )

    if (matched === undefined) return marks

    const selections = new Map<string, { readonly findingRef: string; readonly verdict: EarlierVerdict }>()
    const candidateByRef = new Map<string, SimilarItem>()

    for (const { finding, candidates } of withCandidates) {
      for (const candidate of candidates) candidateByRef.set(candidate.id, candidate)

      const entry = matched[finding.id]

      if (entry !== undefined) {
        selections.set(finding.id, { findingRef: entry.findingRef, verdict: entry.verdict })
      }
    }

    const namedRefs = [...new Set([...selections.values()].map(selection => selection.findingRef))]

    if (namedRefs.length === 0) return marks

    const fates = yield* findingFates('finding-fates', { refs: namedRefs }).pipe(
      Effect.catchTag('StepFailed', () => Effect.undefined)
    )

    if (fates === undefined) return marks

    const fateByRef = new Map(fates.fates.map(entry => [entry.ref, entry.fate]))

    for (const [findingId, selection] of selections) {
      if (selection.verdict === 'distinct') continue

      const candidate = candidateByRef.get(selection.findingRef)

      if (candidate === undefined) continue

      marks.set(findingId, {
        findingRef: selection.findingRef,
        verdict: selection.verdict,
        link: candidate.link,
        fate: fateByRef.get(selection.findingRef) ?? 'unknown'
      })
    }

    return marks
  })

/** What a review found and whether it was approved, which its Output gives with what happened next. */
const reviewedFields = {
  ...ReviewRoleOutput.fields,
  summary: Schema.String.annotate({ description: "What the review leads with: each reviewer's one sentence." }),
  findings: Schema.Array(MergedFinding).annotate({ description: "The panel's findings, merged across reviewers." }),
  approvedFindings: Schema.optional(Schema.Array(ApprovedFinding)).annotate({
    description:
      'In a review since an approved head, the findings about code that head already had; they never block. One in a case the Task lists as Out of scope keeps its case as `item`, at its own severity.'
  }),
  outOfScopeFindings: Schema.optional(Schema.Array(OutOfScopeFinding)).annotate({
    description:
      "The majors and minors in cases the Task lists as Out of scope, earlier reviews' among them; they never block."
  }),
  followUps: Schema.Array(FollowUp).annotate({
    description: 'Each earlier finding, as fixed, changed but not fixed, or still there.'
  }),
  verdicts: Schema.Array(RebuttalVerdict).annotate({
    description: "The panel's verdict on each rebuttal: accepted or not."
  }),
  blocking: Schema.Boolean.annotate({ description: 'Whether any finding blocks the change.' }),
  artifactId: Schema.String.annotate({ description: 'The Artifact holding the review.' }),
  scope: Schema.optional(ReviewedScope).annotate({
    description: "The scope seat's judgement of the Task's scope; absent when there was no Task to judge against."
  }),
  failing: Schema.optional(Schema.Array(Schema.String)).annotate({
    description: 'The checks that fail on the head, given or verified here; the head is not ready while any does.'
  }),
  approval: Schema.optional(
    Schema.Struct({ head: Schema.String, approved: Schema.Boolean, reason: Schema.optional(Schema.String) })
  ).annotate({
    description:
      "Kitman's approval of the ChangeRequest's head, recorded when nothing blocks it; or why it was refused."
  })
}

const Output = Schema.Struct({
  ...reviewedFields,
  next: Schema.optional(
    Schema.Struct({ choice: Schema.Literals(choices), detail: Schema.optional(Schema.String) })
  ).annotate({ description: "What happened after a ChangeRequest's review." }),
  deliversTo: Schema.optional(ResolvedDeliveryTarget).annotate({
    description: 'Where the reviewed delivery lands and the layer it came from.'
  })
})

export class ReviewTargetMissing extends Schema.TaggedError<ReviewTargetMissing>()('ReviewTargetMissing', {
  message: Schema.String
}) {}

/** The base and head are one commit, so there is no change to review. */
export class ReviewDiffEmpty extends Schema.TaggedError<ReviewDiffEmpty>()('ReviewDiffEmpty', {
  message: Schema.String
}) {}

/** A ChangeRequest's target branch is not known, so the review has no base to pin. */
export class ReviewBaseUnpinned extends Schema.TaggedError<ReviewBaseUnpinned>()('ReviewBaseUnpinned', {
  message: Schema.String
}) {}

/** The commits a review diffs, `git diff base...head`, resolved once so every seat reads the same diff. */
export class Ranged extends Schema.TaggedClass<Ranged>()('Ranged', {
  base: Schema.String,
  head: Schema.String,
  /** A ChangeRequest's branches, which its reviewers are told so they need not look it up. */
  branches: Schema.optionalKey(Schema.Struct({ source: Schema.optionalKey(Schema.String), target: Schema.String })),
  /** The forge must pass its own checks before it merges the ChangeRequest; left out where Kitman cannot tell. */
  forgeChecksRequired: Schema.optionalKey(Schema.Boolean),
  /** The epic branch and default branch it diffs, when the review is of an epic's whole change. */
  epic: Schema.optionalKey(Schema.Struct({ branch: Schema.String, defaultBranch: Schema.String }))
}) {}

/** The checks that fail on the head, and why each head test verify never ran is unverified. */
export class Checked extends Schema.TaggedClass<Checked>()('Checked', {
  failing: Schema.Array(Schema.String),
  notRun: Schema.Array(Schema.String)
}) {}

/** The review of every seat's findings, stored. */
export class Reviewed extends Schema.TaggedClass<Reviewed>()('Reviewed', {
  ...reviewedFields,
  fresh: Schema.Array(Schema.String).annotate({ description: 'The ids of the findings no earlier review raised.' }),
  earlierFindings: Schema.optionalKey(Schema.Record(Schema.String, EarlierFindingMark)).annotate({
    description: 'Earlier-finding attributions by finding id; never read by blocking or approval.'
  })
}) {}

const followUp = {
  choice: Schema.Literals(choices),
  detail: Schema.optionalKey(Schema.String)
}

export class Posted extends Schema.TaggedClass<Posted>()('Posted', followUp) {}

/** A Build pushed its fixes to the ChangeRequest. */
export class Fixed extends Schema.TaggedClass<Fixed>()('Fixed', followUp) {}

/** A Build fixed it in a new ChangeRequest. */
export class Built extends Schema.TaggedClass<Built>()('Built', followUp) {}

/** Nothing was posted, fixed or built; `detail` says why when the chosen Build failed. */
export class Done extends Schema.TaggedClass<Done>()('Done', followUp) {}

const unfetchable = (head: string) =>
  `If the Runner cannot fetch revision ${head} (a fork, say), report exactly that as your only finding, a blocker, and stop.`

const targetOf = (input: typeof Input.Type, { base, head, branches, epic }: Ranged) => {
  if (epic !== undefined)
    return `the epic's whole change \`git diff ${base}...${head}\` in your checkout: epic branch \`${epic.branch}\` against default branch \`${epic.defaultBranch}\`, as they stood when this review started. Fetch both from \`origin\` and diff exactly those commits, even if either branch has moved since.`

  if (input.changeRequestId !== undefined && branches !== undefined) {
    const { source, target } = branches
    const from = source === undefined ? '' : ` from source branch \`${source}\``

    return `ChangeRequest ${input.changeRequestId} at revision ${head}: \`git diff ${base}...${head}\`, its change${from} into target branch \`${target}\` as that stood when this review started. This names all you need of the ChangeRequest, so look nothing up: fetch \`${source ?? head}\` and \`${target}\` from \`origin\`, and diff exactly those commits even if either branch has moved since. ${unfetchable(head)}`
  }

  if (input.files === undefined && input.approved !== undefined)
    return [
      `only what the change gained or lost since it was approved at ${input.approved}: compare \`git diff ${base}...${input.approved}\`, the change as approved, with \`git diff ${base}...${head}\`, the change now, in your checkout. The rest was reviewed and approved before.`,
      "Report a problem in code the change already had at the approved head only if it matters, with `approvedCode` set to true: such findings are kept apart and do not block, unless one is a blocker in one of the Task's numbered out-of-scope cases."
    ].join('\n\n')

  return input.files === undefined
    ? `the change \`git diff ${base}...${head}\` in your checkout.`
    : [
        `only these files of the change \`git diff ${base}...${head}\` in your checkout; the rest of it was reviewed and approved before:`,
        ...input.files.map(file => `- ${file}`),
        ...(input.since === undefined
          ? []
          : [`Also review all of \`git diff ${input.since}..${head}\`, whichever files it touches.`])
      ].join('\n')
}

/**
 * The commits the review diffs, read on a Runner when it starts: a ChangeRequest's head against its target branch,
 * else `base` against `head`, else the epic branch against the default branch. A branch that moves later does not move
 * the diff.
 */
const pinnedRange = (input: typeof Input.Type) =>
  Effect.gen(function* () {
    if (input.changeRequestId !== undefined) {
      const status = yield* pipelineStatus('head', {
        changeRequestId: input.changeRequestId,
        forgeChecksRequired: true
      })

      if (status.targetBranch === undefined)
        return yield* new ReviewBaseUnpinned({
          message: `Kitman did not say which branch ChangeRequest ${input.changeRequestId} merges into, so there is no base to review against; update Kitman`
        })

      const [base = ''] = yield* resolveRevisions('pin', [`origin/${status.targetBranch}`])

      return new Ranged({
        base,
        head: status.head.toLowerCase(),
        branches: {
          ...(status.sourceBranch === undefined ? undefined : { source: status.sourceBranch }),
          target: status.targetBranch
        },
        ...(status.forgeChecksRequired === undefined ? undefined : { forgeChecksRequired: status.forgeChecksRequired })
      })
    }

    if ((input.base === undefined || input.head === undefined) && input.epic !== undefined) {
      const { branch, defaultBranch } = input.epic
      const [base = '', head = ''] = yield* resolveRevisions('pin', [`origin/${defaultBranch}`, `origin/${branch}`])

      return new Ranged({ base, head, epic: { branch, defaultBranch } })
    }

    if (input.base === undefined || input.head === undefined)
      return yield* new ReviewTargetMissing({ message: 'Name a ChangeRequest, or both base and head revisions' })

    const [base = '', head = ''] = yield* resolveRevisions('pin', [input.base, input.head])

    return new Ranged({ base, head })
  })

/** A review of the whole change judges its scope; one of some files or of a change since an approval does not. */
const wholeChange = (input: typeof Input.Type) => input.files === undefined && input.approved === undefined

const casesOf = (input: typeof Input.Type) => listedCases(input.taskOutOfScope)

/** The criteria that moved to another Task, by their trimmed text, which Kitman set when this Review started. */
const movedOf = (input: typeof Input.Type): ReadonlySet<string> =>
  new Set((input.taskSplit ?? []).flatMap(entry => entry.criteria.map(criterion => criterion.trim())))

const notMoved = (input: typeof Input.Type, criteria: readonly string[] = []) => {
  const moved = movedOf(input)

  return criteria.filter(criterion => !moved.has(criterion.trim()))
}

/** The criteria of a split no Task took, which only a met judgement settles. */
const unsplitOf = (input: typeof Input.Type) => [...new Set(notMoved(input, input.unsplitCriteria))]

/** The criteria a split Question named and no Task took, by their trimmed text: no answer puts one out of scope. */
const askedOf = (input: typeof Input.Type): ReadonlySet<string> =>
  new Set([...notMoved(input, input.taskSplitAsked), ...unsplitOf(input)].map(criterion => criterion.trim()))

const unmetCriteriaOf = (input: typeof Input.Type) =>
  casesOf(input).length === 0 ? [] : notMoved(input, input.unmetCriteria)

const afterMergeCriteriaOf = (input: typeof Input.Type) => [...new Set(notMoved(input, input.afterMergeCriteria))]

/** The criteria the scope seat judges by number: those of a split no Task took, then the unmet ones; without an Out of scope list, only those and the ones answered after merge. */
const criteriaOf = (input: typeof Input.Type) =>
  casesOf(input).length === 0
    ? [...new Set([...unsplitOf(input), ...afterMergeCriteriaOf(input)])]
    : [
        ...new Set([
          ...unsplitOf(input),
          ...unmetCriteriaOf(input),
          ...notMoved(input, input.metCriteria),
          ...afterMergeCriteriaOf(input)
        ])
      ]

/** The lines that can hold a change: the Task's criteria Kitman gave, or without them the numbered entries. */
const reviewCriteriaOf = (input: typeof Input.Type) => input.taskCriteria ?? criteriaOf(input)

const outOfScopePrompt = (cases: readonly string[]) =>
  [
    "The Task's Out of scope list is these numbered cases, and no other list in your brief is. The change need not handle them, so a case it does not handle is not missing scope:",
    ...numberedCases(cases),
    "Report a problem in one of them at its real severity, with `outOfScope` set to the case's number: a major or minor is kept apart and does not block. A blocker there, such as a security hole or lost data, still blocks."
  ].join('\n')

const wholeScopePrompt =
  "If your brief has a Task, judge its scope and give it as `scope`: does the change make the Task's Promise true, if it has one, and do what the Task's description and each of its Acceptance Criteria ask? Judge it against what is still agreed: a criterion or part an answer under your brief's Answers so far put out of scope is reported, not unmet; list each in `reported`, one line each, unless it is a numbered criterion your brief asks you to judge in `criteria`, and leave it out of `unmet`. Set `met` to true only if the change does all the rest, and list in `unmet` one line for the Promise and each other criterion or part of the description that is not done, except a numbered criterion, which you judge in `criteria` alone. If your brief has no Task, leave `scope` out."

const rejudgedScopePrompt = (
  { unmet, outOfScope: apart = [] }: ReviewedScope,
  numbered: readonly string[],
  afterMerge: readonly string[]
) => {
  const shown = unmet.filter(item => !numbered.includes(item))
  const outOfScope = apart.filter(({ part }) => !afterMerge.includes(part))

  return [
    [
      "If your brief has a Task, judge its scope again and give it as `scope`. An earlier round judged what the Task's Promise, if it has one, its description and Acceptance Criteria ask, and that stands, so do not judge all of it again.",
      ...(unmet.length === 0
        ? ['It found nothing unmet.']
        : shown.length === 0
          ? ['What it found unmet is among the numbered criteria below, which you judge by number.']
          : [
              `It found these unmet. Judge each of these again, against the code at the head, and list each that is still not done in \`unmet\`, in the same words${numbered.length === 0 ? '' : ', unless it is one of the numbered criteria below: judge that one by its number alone, which wins over any line naming it'}:`,
              ...shown.map(item => `- ${item}`)
            ])
    ].join('\n'),
    ...(outOfScope.length === 0
      ? []
      : [
          [
            "It found these not done only because of one of the Task's numbered out-of-scope cases. They stay reported apart, so leave them out of `unmet`:",
            ...outOfScope.map(({ part, item }) => `- ${inCase(part, item)}`)
          ].join('\n')
        ]),
    "Also list in `unmet`, one line each, the Promise and any criterion or part the fix undoes, except a numbered criterion, which you judge in `criteria` alone. What an answer under your brief's Answers so far put out of scope is reported, not unmet: list each of these in `reported` instead, unless it is a numbered criterion. Set `met` to true only if `unmet` is empty. If your brief has no Task, leave `scope` out."
  ].join('\n\n')
}

/** A review of a fix: given an earlier review's findings, or the head an earlier review read. */
const fixRound = (input: typeof Input.Type) => (input.earlier?.length ?? 0) > 0 || input.reviewed !== undefined

/** The lines a seat's text may name: the Task's criteria, the numbered ones, and those a split moved or asked. */
const namingPoolOf = (input: typeof Input.Type) => [
  ...new Set([
    ...(input.taskCriteria ?? []),
    ...criteriaOf(input),
    ...(input.taskSplit ?? []).flatMap(entry => entry.criteria),
    ...(input.taskSplitAsked ?? [])
  ])
]

/** A reported line less the criteria a split asked: a line naming only those is dropped. */
const reportedUnasked = (lines: readonly string[], pool: readonly string[], asked: ReadonlySet<string>) =>
  lines.flatMap(line => {
    const named = criteriaNamed(line, pool)

    return named.some(criterion => asked.has(criterion.trim()))
      ? named.filter(criterion => !asked.has(criterion.trim()))
      : [line]
  })

/** What a split asked is never reported, what no Task took is never waived by a case, and what moved is never unmet. */
const withoutSplitWaivers = (scope: ReviewedScope, input: typeof Input.Type): ReviewedScope => {
  const moved = movedOf(input)
  const asked = askedOf(input)
  const unsplit = new Set(unsplitOf(input).map(criterion => criterion.trim()))
  const pool = namingPoolOf(input)
  const reported = reportedUnasked(scope.reported ?? [], pool, asked)
  const outOfScope = (scope.outOfScope ?? []).filter(({ part }) => !unsplit.has(part.trim()))
  const { reported: _, outOfScope: _outOfScope, ...rest } = scope

  return {
    ...rest,
    unmet: scope.unmet.filter(line => !moved.has(line.trim())),
    ...(scope.criteria === undefined
      ? undefined
      : { criteria: scope.criteria.filter(entry => !moved.has(entry.criterion.trim())) }),
    ...(reported.length === 0 ? undefined : { reported }),
    ...(outOfScope.length === 0 ? undefined : { outOfScope })
  }
}

/**
 * The scope seat's judgement less what a split settles: an entry naming only moved criteria is dropped, and a report
 * or case on a criterion a split asked and no Task took is no judgement of it. `dropped` says an entry was dropped.
 */
const splitSeatScope = (seat: typeof SeatScope.Type, input: typeof Input.Type) => {
  const moved = movedOf(input)
  const asked = askedOf(input)
  const unsplit = new Set(unsplitOf(input).map(criterion => criterion.trim()))
  const numbered = criteriaOf(input)
  const pool = namingPoolOf(input)
  const isMoved = (criterion: string) => moved.has(criterion.trim())
  const isUnsplit = (criterion: string) => unsplit.has(criterion.trim())
  let dropped = false

  const unmoved = (named: readonly string[]) => {
    if (named.some(isMoved)) dropped = true

    return named.filter(criterion => !isMoved(criterion))
  }

  const unmet = seat.unmet.flatMap((entry): readonly (typeof seat.unmet)[number][] => {
    const text = isText(entry)
      ? entry
      : entry.criterion === undefined && entry.quotes === undefined
        ? entry.part
        : undefined

    if (text !== undefined) {
      const named = criteriaNamed(text, pool)
      const waivesUnsplit = !isText(entry) && entry.outOfScope !== undefined && named.some(isUnsplit)

      if (!named.some(isMoved) && !waivesUnsplit) return [entry]
      const kept = unmoved(named)

      if (isText(entry)) return kept
      const { outOfScope: _, ...plain } = entry

      return kept.map(criterion => ({ ...(isUnsplit(criterion) ? plain : entry), part: criterion, quotes: criterion }))
    }

    if (isText(entry)) return [entry]
    const { outOfScope: _, ...plain } = entry
    const numberedText = entry.criterion === undefined ? undefined : numbered[entry.criterion - 1]

    if (numberedText !== undefined) return [unsplit.has(numberedText.trim()) ? plain : entry]

    const named = entry.quotes === undefined ? [] : criteriaNamed(entry.quotes, input.taskCriteria ?? pool)

    if (!named.some(isMoved) && !named.some(criterion => unsplit.has(criterion.trim()))) return [entry]

    return unmoved(named).map(criterion => ({
      ...(unsplit.has(criterion.trim()) ? plain : entry),
      part: criterion,
      quotes: criterion
    }))
  })

  const reported = reportedUnasked(seat.reported ?? [], pool, asked)

  const criteria = seat.criteria?.map(entry => {
    const criterion = numbered[entry.criterion - 1]

    if (criterion === undefined || !asked.has(criterion.trim())) return entry
    const { reported: _, outOfScope: _outOfScope, ...rest } = entry

    return unsplit.has(criterion.trim()) || entry.outOfScope === undefined
      ? rest
      : { ...rest, outOfScope: entry.outOfScope }
  })

  const { reported: _, criteria: _criteria, ...rest } = seat

  return {
    scope: {
      ...rest,
      unmet,
      ...(reported.length === 0 ? undefined : { reported }),
      ...(criteria === undefined ? undefined : { criteria })
    },
    dropped
  }
}

/** The criteria a split moved are reported, never unmet; a scope only they held unmet is met. */
const withMoved = (
  scope: ReviewedScope | undefined,
  input: typeof Input.Type,
  dropped: boolean
): ReviewedScope | undefined => {
  if (scope === undefined) return undefined
  const split = withoutSplitWaivers(scope, input)
  const listed = [...new Set((input.taskSplit ?? []).flatMap(entry => entry.criteria))]

  if (listed.length === 0) return split

  return {
    ...split,
    met: split.met || (dropped && split.unmet.length === 0),
    reported: [...new Set([...(split.reported ?? []), ...listed])]
  }
}

/** In a review of a fix, the earlier judgement; a part put in a case the Task no longer lists is unmet again. */
const earlierScope = (input: typeof Input.Type): ReviewedScope | undefined => {
  if (!fixRound(input) || input.scope === undefined) return undefined

  const { outOfScope = [], judged: _, ...scope } = withoutSplitWaivers(input.scope, input)
  const listed = outOfScope.filter(({ item }) => casesOf(input).includes(item))
  const unlisted = outOfScope.flatMap(entry => (listed.includes(entry) ? [] : [entry.part]))

  return {
    ...scope,
    ...(unlisted.length === 0 ? undefined : { met: false, unmet: [...new Set([...scope.unmet, ...unlisted])] }),
    ...(listed.length === 0 ? undefined : { outOfScope: listed })
  }
}

/** The earlier judgement a review of a fix starts from; undefined when it is unmet but names nothing. */
const scopeToRejudge = (input: typeof Input.Type) => {
  const scope = earlierScope(input)

  return scope?.met === true || (scope?.unmet.length ?? 0) > 0 ? scope : undefined
}

/** The numbered criteria an earlier round of this review found not done, which a review of the fix must judge again. */
const earlierOpenCriteriaOf = (input: typeof Input.Type) => {
  const scope = earlierScope(input)

  const open = new Set([
    ...(scope?.unmet ?? []),
    ...(scope?.criteria ?? []).flatMap(entry => (entry.status === 'open' ? [entry.criterion] : []))
  ])

  return criteriaOf(input).filter(criterion => open.has(criterion))
}

const unconfirmedCriteriaOf = (input: typeof Input.Type) => {
  const confirmed = earlierScope(input)?.afterMerge ?? []

  return afterMergeCriteriaOf(input).filter(criterion => !confirmed.includes(criterion))
}

/** The numbered criteria the scope seat must judge in every review: those answered not met, those found not done, and those after merge not yet confirmed. */
const requiredCriteriaOf = (input: typeof Input.Type) => [
  ...new Set([
    ...unsplitOf(input),
    ...unmetCriteriaOf(input),
    ...earlierOpenCriteriaOf(input),
    ...unconfirmedCriteriaOf(input)
  ])
]

const numbersOf = (input: typeof Input.Type, criteria: readonly string[]) =>
  criteriaOf(input).flatMap((criterion, index) => (criteria.includes(criterion) ? [index + 1] : []))

const answeredPrompt = (input: typeof Input.Type) => {
  const unsplit = numbersOf(input, unsplitOf(input))
  const notMet = numbersOf(input, unmetCriteriaOf(input)).filter(number => !unsplit.includes(number))
  const afterMerge = numbersOf(input, afterMergeCriteriaOf(input))

  const reopened = numbersOf(input, earlierOpenCriteriaOf(input)).filter(number => !notMet.includes(number))
  const unconfirmed = numbersOf(input, unconfirmedCriteriaOf(input))
  const confirmed = afterMerge.filter(number => !unconfirmed.includes(number) && !reopened.includes(number))

  const required = [...new Set([...unsplit, ...notMet, ...reopened, ...unconfirmed])].toSorted(
    (left, right) => left - right
  )

  const others = criteriaOf(input).length > unsplit.length + notMet.length + afterMerge.length

  const answered = [
    ...(unsplit.length === 0 ? [] : [`${unsplit.join(', ')} split, though no Task took them`]),
    ...(notMet.length === 0 ? [] : [`${notMet.join(', ')} not met`]),
    ...(afterMerge.length === 0 ? [] : [`${afterMerge.join(', ')} after merge`])
  ]

  return [
    answered.length === 0
      ? 'The implementer answered each of them met.'
      : `The implementer answered ${answered.join(', and ')}${others ? ', and the rest met' : ''}.`,
    ...(unsplit.length === 0
      ? []
      : [
          `Judge ${unsplit.join(', ')} as any criterion: no answer about a split puts one out of scope, so never set \`reported\` or \`outOfScope\` on one, and give \`met: true\` only if the change does it.`
        ]),
    ...(afterMerge.length === 0
      ? []
      : [
          `The result of ${afterMerge.join(', ')} shows only once the change is merged. Judge each of those by the code, by its number, in one of three ways: \`afterMerge: true\` to confirm the change contains what will make it true once merged; \`met: true\` if it can be shown now and the change does it; or neither, if it is not done, because that part is missing or because it could be shown now and is not. Never judge one not done only because its result cannot be seen yet, and never report one as out of scope.`
        ]),
    ...(reopened.length === 0 ? [] : [`An earlier round found ${reopened.join(', ')} not done.`]),
    ...(confirmed.length === 0
      ? []
      : [
          `An earlier round confirmed ${confirmed.join(', ')}, which stands without a new judgement. Judge one again only to give \`met: true\`, if it can be shown now and the change does it, or neither, if the change no longer does it.`
        ]),
    required.length === 0
      ? `Give one${confirmed.length === 0 ? '' : ' for any other'} only if the change does not do it.`
      : `Judge ${required.join(', ')} every time, and any other${confirmed.length === 0 ? '' : ' not confirmed'} only if the change does not do it.`
  ].join(' ')
}

const taskCriteriaPrompt = (criteria: readonly string[]) =>
  [
    "The Task's acceptance criteria, as Kitman gives them:",
    ...(criteria.length === 0 ? ['None: the Task has no acceptance criteria.'] : criteria.map(item => `- ${item}`)),
    'For one of these that is not done and has no number, give it in `unmet` as `{ part, quotes }`, with the criterion copied from this list into `quotes`. A part of the Promise or the description that no criterion states is reported as a gap and holds nothing.'
  ].join('\n')

const movedPrompt = (input: typeof Input.Type) => {
  const entries = (input.taskSplit ?? []).filter(entry => entry.criteria.length > 0)

  return entries.length === 0
    ? []
    : [
        [
          'These acceptance criteria of the Task moved to another Task:',
          ...entries.flatMap(entry => entry.criteria.map(criterion => `- ${criterion} (${splitOffTo(entry)})`)),
          'These, and the work only they describe, are not part of this change: do not give them, or a part of the Promise or description that only they cover, as not done.'
        ].join('\n')
      ]
}

const askedPrompt = (input: typeof Input.Type) => {
  const asked = [...new Set([...unsplitOf(input), ...notMoved(input, input.taskSplitAsked)])]

  return asked.length === 0
    ? []
    : [
        [
          'A split of these acceptance criteria was asked and no Task took them:',
          ...asked.map(criterion => `- ${criterion}`),
          'No answer about a split puts them out of scope: judge each as any criterion, and never list one in `reported`.'
        ].join('\n')
      ]
}

const scopePrompt = (input: typeof Input.Type) => {
  const earlier = scopeToRejudge(input)

  return [
    earlier === undefined
      ? wholeScopePrompt
      : rejudgedScopePrompt(earlier, criteriaOf(input), afterMergeCriteriaOf(input)),
    ...(casesOf(input).length === 0
      ? []
      : [
          `A part that is not done only because it falls in one of the Task's numbered out-of-scope cases is never unmet, even where the Promise, the description or a criterion covers it. Give it in \`unmet\` as \`{ part, outOfScope }\`, with the case's number; Kitman reports it apart. Give each part once${criteriaOf(input).length === 0 ? '' : ', and a numbered criterion only by its number'}.`
        ]),
    ...(criteriaOf(input).length === 0
      ? []
      : [
          [
            [
              "The Task's acceptance criteria are numbered below, in the implementer's words. Judge a numbered criterion in `criteria` alone, by its number, as `{ criterion, met }`: `met` true only if the change does it. For one not done only because of a numbered out-of-scope case, also set `outOfScope` to the case's number; for one an answer under your brief's Answers so far put out of scope, set `reported` to true instead" +
                (afterMergeCriteriaOf(input).length === 0 ? '' : ', but never either for one answered after merge') +
                ". Leave them out of `unmet` and `reported`, even one an answer put out of scope or one you would word as the Task does: Kitman lists them there itself, and a criterion's number wins over any line there that names it. If you still give a line in `unmet` about one, give it as `{ part, criterion }` with the criterion's number.",
              answeredPrompt(input)
            ].join(' '),
            ...numberedCases(criteriaOf(input))
          ].join('\n')
        ]),
    ...(input.taskCriteria === undefined ? [] : [taskCriteriaPrompt(input.taskCriteria)]),
    ...movedPrompt(input),
    ...askedPrompt(input),
    ...(input.outcome === undefined ? [] : [`The Outcome to prove is ${input.outcome}.`]),
    ...(input.claims === undefined || input.claims.length === 0
      ? []
      : [
          earlier === undefined
            ? 'The implementer claims it built these. Check them against the code rather than taking them on trust:'
            : 'The implementer claims these. Check those about the fix or an unmet item against the code rather than taking them on trust:',
          ...input.claims.map(claim => `- ${claim}`)
        ])
  ].join('\n\n')
}

const exhaustivePrompt = (subject: string) =>
  [
    `Review exhaustively, in this one pass. For each rule or check ${subject} adds or alters, such as who may read or change what, a validation, a limit or a state transition, trace it through every caller and every input it can get before you report: each kind of actor, each visibility, Team and Mission scope, and ids the caller gives.`,
    'Report every finding of every severity in this one pass, grouped by the rule it breaks: do not stop at the first serious one in an area, and hold none back for a later round. Give each its `rule`, worded alike for every finding that breaks the same rule, and its `checked`: the sibling cases of that rule you checked and found fine, so the next round need not explore them again.'
  ].join(' ')

const earlierPrompt = (earlier: readonly MergedFinding[], cases: readonly string[]) =>
  [
    [
      'Earlier rounds, by both reviewers, left these findings open. Give each as a `followUps` entry with its id: fixed, changed (the code moved but the problem stands) or still_there. Do not report them again as findings.',
      'For each blocker or major you find not fixed, give on its entry the `basis` and `cites` it breaks, as for a finding: without them it is carried as a minor, and a severity you raise to major or blocker counts only with them.',
      ...(cases.length === 0
        ? []
        : [
            "If one that is not fixed is in one of the Task's numbered out-of-scope cases, set `outOfScope` on its entry to the case's number.",
            'If one that is not fixed now has another severity, worse or less bad, set `severity` on its entry to its severity now: a blocker always blocks.',
            'Report a different problem on the same line as a finding.'
          ])
    ].join(' '),
    ...earlier.map(finding => `- ${finding.id} (${finding.severity}): ${finding.detail}`)
  ].join('\n')

const lookedPrompt = (looked: readonly MergedFinding[]) =>
  [
    'Kitman found these by looking at the running software. Only another look or an accepted rebuttal settles one, so give no `followUps` entry for one and do not report it again as a finding:',
    ...looked.map(finding => `- ${finding.id} (${finding.severity}): ${finding.detail}`)
  ].join('\n')

const editedCriteriaPrompt =
  "A person edited the Task's acceptance criteria during the Run. Judge the change against them only as the Task in your brief has them now: a claim, a numbered criterion, an earlier unmet line or an earlier finding that rests only on a criterion the Task no longer has no longer counts. Give such an earlier finding as fixed, judge no such criterion, and report nothing that rests only on one."

const outsideFixPrompt = (cases: readonly string[]) =>
  [
    'Raise a new problem outside the fix and the code it touches only if it is a blocker; report one that is not as a minor with `outsideFix` set to true, which does not block landing.',
    ...(cases.length === 0
      ? []
      : [
          "A problem in one of the Task's numbered out-of-scope cases is the exception: report it at its real severity, with `outOfScope` set."
        ])
  ].join(' ')

/** The fix a review of one reads, in place of the change `targetOf` names. */
const fixTargetOf = (input: typeof Input.Type, { head, branches, epic }: Ranged) => {
  const from = input.reviewed ?? (input.files === undefined ? undefined : input.since)
  const branch = branches === undefined ? epic?.branch : (branches.source ?? head)

  return [
    `${
      from === undefined
        ? `the fix made since the earlier review, up to revision ${head}, which you find from the open findings and \`git log\`,`
        : `the fix, \`git diff ${from}..${head}\`,`
    } and the code it touches. An empty fix means nothing was changed, so judge only what is asked below. An earlier round reviewed the rest of the change, so do not review that again. You may read any other code you need.`,
    'The commits merging the target branch brought in are not the fix; what such a merge changed in this change, such as a settled conflict, is.',
    ...(input.files === undefined
      ? input.approved === undefined
        ? []
        : [
            `The change was approved at ${input.approved}. Report a problem in code it already had there only if it matters, with \`approvedCode\` set to true: such findings are kept apart and do not block, unless one is a blocker in one of the Task's numbered out-of-scope cases.`
          ]
      : [
          [
            'Whatever changed in these files since then, even by merging the target branch, counts as the fix:',
            ...input.files.map(file => `- ${file}`)
          ].join('\n')
        ]),
    ...(branch === undefined
      ? []
      : [
          `Look nothing up: fetch \`${branch}\` from \`origin\`, and read exactly revision ${head} even if it has moved since. ${unfetchable(head)}`
        ])
  ].join('\n\n')
}

const panelOf = (reviewers: number, fixing: boolean) =>
  reviewers === 1
    ? `You are the only reviewer${fixing ? ' of this round' : ''}.`
    : `You are one of ${reviewers === 2 ? 'two' : reviewers} reviewers.`

const promptFor = (
  seat: ReviewSeat,
  reviewers: number,
  range: Ranged,
  input: typeof Input.Type,
  { failing, notRun }: Checked
) =>
  [
    `${panelOf(reviewers, fixRound(input))} Follow your \`${seat.skill}\` skill; if you do not have it: ${seat.focus}`,
    `Review ${fixRound(input) ? fixTargetOf(input, range) : targetOf(input, range)}`,
    'Give `summary`: one sentence on whether it can merge and what matters most.',
    'Report each problem as a finding: its severity; the file path from the repository root; the line; and the detail. When it is one instance of a class of bug, name every other instance in the diff in its detail. Report nothing you have not checked in the code.',
    "Rely on Kitman's `verify` Step evidence (and `check_output`) instead of re-running the repository's test suite; only run a targeted check when reproducing a specific finding not covered by the gate.",
    ...(input.verifying === true
      ? [
          "Kitman runs the repository's checks on this head while you review, so their results are not in yet: do not wait for them or run them yourself, and do not say that they pass. The implementer gets each one that fails together with your findings, so do not report a failing check as a finding."
        ]
      : []),
    severityPrompt,
    exhaustivePrompt(fixRound(input) ? 'the fix' : 'the change'),
    "What an answer under your brief's Answers so far put out of scope is reported, not missing: do not report it as a finding.",
    ...(casesOf(input).length === 0 ? [] : [outOfScopePrompt(casesOf(input))]),
    'If the diff is too big to review in one go, review it directory by directory and say so in a finding on the first file you skipped.',
    gateChangePrompt,
    ...(seat.name === scopeSeat && wholeChange(input) ? [scopePrompt(input)] : []),
    ...(input.criteriaEdited === true ? [editedCriteriaPrompt] : []),
    ...(followedOf(input).length === 0 ? [] : [earlierPrompt(followedOf(input), casesOf(input))]),
    ...(lookedOf(input).length === 0 ? [] : [lookedPrompt(lookedOf(input))]),
    ...(fixRound(input) ? [outsideFixPrompt(casesOf(input))] : []),
    ...(failing.length === 0
      ? []
      : [
          `These checks fail on this head and are not known to fail on the base: ${failing.join(', ')}. The implementer has their output, so do not report them as findings, and do not say it can merge while they fail.`
        ]),
    ...(notRun.length === 0
      ? []
      : [
          [
            'Verify never ran these tests: its checks passed with them skipped. Treat what they test as unverified, not as passing; read each in the code, report one that looks wrong as a finding, and do not say it can merge on their strength.',
            ...notRun.map(item => `- ${item}`)
          ].join('\n')
        ]),
    ...(input.rebuttals === undefined || input.rebuttals.length === 0
      ? []
      : [
          'The implementer disputes these findings. For each, give a verdict: accepted if the rebuttal is right and the finding should be dropped.',
          ...input.rebuttals.map(rebuttal => `- ${rebuttal.findingId}: ${rebuttal.reason}`)
        ])
  ].join('\n\n')

const gateChangePrompt = [
  "The repository's task runner and toolchain decide what its checks and Repository Commands run, so a change to them is a change to the repository's own gate: mise (`mise.toml`, `.mise.toml`, `.mise/`, `.tool-versions`), just (`justfile`), make (`Makefile`, `*.mk`), the `scripts` of a package.json, or a devcontainer (`.devcontainer/`, `.devcontainer.json`).",
  'For each such file the change touches, report a finding on it whose detail starts with `Gate change:` and says which checks or commands it changes and how, so a person sees it. Its severity follows the rules above; with nothing wrong in it, it is a minor.'
].join('\n')

const severityPrompt = [
  'A finding is a blocker (must not ship) or a major (fix before merge) only when it breaks one of these, given as `basis` with `cites`:',
  "- `criterion`: one of the Task's acceptance criteria, quoted in `cites` in the Task's words. The Promise, the title and the description are not acceptance criteria.",
  '- `rule`: a rule a file in the repository states, such as AGENTS.md, CLAUDE.md, a doc, an ADR, CONTEXT.md, or lint or compiler configuration; `cites` names the file and gives the rule in its words. A constraint or instruction in your own brief is no basis.',
  '- `regression`: behaviour that worked at the base; `cites` says what worked and how the change breaks it.',
  '- `security`: `cites` says what an attacker can do, or what data is exposed or lost.',
  "Anything else is a minor, however sure you are: a convention you prefer, an edge case no criterion names, a hardening idea. Kitman reports a blocker or major without a basis and a citation, or citing as a criterion a line that is none of the Task's criteria, as a minor."
].join('\n')

const rank = { still_there: 0, changed: 1, fixed: 2 } as const

/** A review of a fix lands past a new problem outside it unless that problem is a blocker. */
const outsideFixAsMinor = (finding: PanelFinding): PanelFinding =>
  finding.subject === undefined && finding.outsideFix === true && finding.severity === 'major'
    ? { ...finding, severity: 'minor' }
    : finding

/**
 * The findings to follow up: the open ones, and those kept apart in a case the Task no longer lists. One of those on an
 * open finding's line keeps an id of its own, so a rebuttal of the open one does not settle it.
 */
const earlierOf = (input: typeof Input.Type): readonly MergedFinding[] => {
  // A gap is reported again by each review that finds it, so it is never followed up.
  const followed = new Map(
    (input.earlier ?? []).flatMap(finding => (finding.id.startsWith('gap: ') ? [] : [[finding.id, finding] as const]))
  )

  for (const { item, problem: _, ...finding } of input.outOfScopeFindings ?? []) {
    if (casesOf(input).includes(item)) continue
    const taken = new Set(followed.keys())
    const id = taken.has(finding.id) ? ownId(inCase(finding.id, item), taken) : finding.id

    followed.set(id, { ...finding, id })
  }

  return [...followed.values()]
}

const followedOf = (input: typeof Input.Type) => earlierOf(input).filter(finding => finding.subject === undefined)

const lookedOf = (input: typeof Input.Type) => earlierOf(input).filter(finding => finding.subject !== undefined)

const keptApart = (
  finding: MergedFinding & { readonly problem?: string },
  item: string
): readonly OutOfScopeFinding[] =>
  finding.severity === 'blocker' ? [] : [{ ...finding, severity: finding.severity, item }]

const detailOf = (detail: string, rule: string | undefined, checked: readonly string[]) =>
  [
    ...(rule === undefined ? [] : [`[${rule}]`]),
    detail,
    ...(checked.length === 0 ? [] : [`Checked and fine: ${checked.join('; ')}.`])
  ].join(' ')

const severityRank = { blocker: 0, major: 1, minor: 2 } as const

const ownId = (id: string, taken: ReadonlySet<string>) => {
  if (!taken.has(id)) return id
  let number = 2

  while (taken.has(`${id} (${number})`)) number++

  return `${id} (${number})`
}

const wordingsOf = ({ detail, problem }: OutOfScopeFinding) => (problem === undefined ? [detail] : [detail, problem])

/** Each problem once, at the worst severity given it, under an id of its own so each is followed up alone. */
const distinctApart = (
  findings: readonly OutOfScopeFinding[],
  taken: ReadonlySet<string> = new Set()
): readonly OutOfScopeFinding[] => {
  const kept: OutOfScopeFinding[] = []

  for (const finding of findings) {
    const index = kept.findIndex(
      known =>
        findingId(known) === findingId(finding) &&
        known.item === finding.item &&
        wordingsOf(known).some(wording => wordingsOf(finding).includes(wording))
    )

    const same = kept[index]

    if (same === undefined) {
      kept.push({ ...finding, id: ownId(finding.id, new Set([...taken, ...kept.map(known => known.id)])) })
      continue
    }

    kept[index] = {
      ...same,
      ...(same.problem !== undefined || finding.problem === undefined ? undefined : { problem: finding.problem }),
      severity: severityRank[finding.severity] < severityRank[same.severity] ? finding.severity : same.severity,
      seats: [...new Set([...same.seats, ...finding.seats])]
    }
  }

  return kept
}

const blockingSeatsOf = (finding: MergedFinding) =>
  isBlocking(finding) ? (finding.blockingSeats ?? finding.seats) : []

const stillOpen = ' Still open on this line: '

const problemsOf = (detail: string) => detail.split(stillOpen).map(problem => problem.trim())

/** A worse problem on an open finding's line, with that finding's own. */
const withEarlier = (worse: MergedFinding, earlier: MergedFinding): MergedFinding => {
  const { blockingSeats: _, ...finding } = worse
  const seats = [...new Set([...earlier.seats, ...worse.seats])]
  const blockingSeats = [...new Set([...blockingSeatsOf(earlier), ...blockingSeatsOf(worse)])]

  return {
    ...finding,
    detail: `${finding.detail}${stillOpen}${earlier.detail}`,
    seats,
    ...(blockingSeats.length === seats.length ? undefined : { blockingSeats })
  }
}

/** The finding alone, without what a seat says beside it. */
const unmarked = ({
  approvedCode: _approvedCode,
  rule: _rule,
  checked: _checked,
  outsideFix: _outsideFix,
  outOfScope: _outOfScope,
  ...finding
}: PanelFinding): Finding => finding

/**
 * Merges the seats' findings with the rule and the cases checked for each in its detail, those of one rule together.
 * A line takes the first rule any seat gave it and every seat's checked cases, whichever seat's detail the merge keeps.
 */
const groupedByRule = (
  bySeat: { readonly [seat: string]: readonly PanelFinding[] },
  cases: readonly string[],
  taken: Set<string>
) => {
  const rules = new Map<string, string>()
  const checked = new Map<string, Set<string>>()

  for (const finding of Object.values(bySeat).flat()) {
    const id = findingId(finding)

    if (finding.rule !== undefined && !rules.has(id)) rules.set(id, finding.rule)
    checked.set(id, new Set([...(checked.get(id) ?? []), ...(finding.checked ?? [])]))
  }

  const detailed = (finding: PanelFinding) =>
    detailOf(finding.detail, rules.get(findingId(finding)), [...(checked.get(findingId(finding)) ?? [])])

  // Across seats a blocker merges by line unless marked with a case the line's first blocker lacks.
  const distinct: (MergedFinding & { readonly problem: string })[] = []

  const blockers = Object.entries(bySeat).flatMap(([seat, seatFindings]) =>
    seatFindings.flatMap(finding => (finding.severity === 'blocker' ? [{ seat, finding }] : []))
  )

  const firstOn = new Map<string, PanelFinding>()

  for (const { finding } of blockers) if (!firstOn.has(findingId(finding))) firstOn.set(findingId(finding), finding)

  const merges = new Set(
    Object.keys(bySeat).flatMap(seat =>
      [...firstOn].flatMap(([id, first]) => {
        const own = blockers
          .filter(entry => entry.seat === seat && findingId(entry.finding) === id)
          .map(entry => entry.finding)

        return own.find(finding => finding.detail === first.detail) ?? own[0] ?? []
      })
    )
  )

  const merging = Object.entries(bySeat).map(
    ([seat, seatFindings]) =>
      [
        seat,
        seatFindings.flatMap(finding => {
          const id = findingId(finding)
          const first = firstOn.get(id)
          const marked = caseOf(cases, finding)

          const another =
            finding.subject === undefined &&
            finding.severity === 'blocker' &&
            cases.length > 0 &&
            finding.detail !== first?.detail &&
            (!merges.has(finding) || (marked !== undefined && marked !== (first && caseOf(cases, first))))

          if (!another) return [finding]

          const index = distinct.findIndex(known => known.id === id && known.problem === finding.detail)
          const known = distinct[index]

          if (known === undefined)
            distinct.push({
              ...unmarked(finding),
              id,
              detail: detailed(finding),
              seats: [seat],
              problem: finding.detail
            })
          else distinct[index] = { ...known, seats: [...new Set([...known.seats, seat])] }

          return []
        })
      ] as const
  )

  const findings = mergeFindings(
    Object.fromEntries(
      merging.map(([seat, seatFindings]) => [
        seat,
        seatFindings.map(finding => ({ ...unmarked(finding), detail: detailed(finding) }))
      ])
    )
  )

  for (const finding of findings) taken.add(finding.id)

  const apart = distinct.map(({ problem: _problem, ...finding }) => {
    const own = ownId(finding.id, taken)

    taken.add(own)

    return { ...finding, id: own }
  })

  // Groups keep the order of their worst finding, as mergeFindings sorts by severity.
  const groupOf = (finding: MergedFinding) => rules.get(findingId(finding)) ?? finding.id
  const all = [...findings, ...apart]
  const order = [...new Set(all.map(groupOf))]

  return all.toSorted((left, right) => order.indexOf(groupOf(left)) - order.indexOf(groupOf(right)))
}

/** Each earlier finding's status: the worst any seat gave, and still there when no seat answered for it. */
const followUpsOf = (earlier: readonly MergedFinding[], answers: readonly (typeof FollowUp.Type)[]) =>
  earlier.map(finding => {
    const statuses = answers.flatMap(answer => (answer.id === finding.id ? [answer.status] : []))

    return {
      id: finding.id,
      status:
        statuses.length === 0
          ? ('still_there' as const)
          : statuses.reduce((worst, status) => (rank[status] < rank[worst] ? status : worst))
    }
  })

type SeatedFollowUp = typeof SeatFollowUp.Type & { readonly seat: string }

/**
 * An earlier finding as it stands now. A blocker or major keeps blocking only with a basis that counts, its own or one a
 * follow-up that finds it not fixed gives; a follow-up's severity counts when it lowers it, or raises it with a basis.
 */
const currentOf = (
  finding: MergedFinding,
  answers: readonly SeatedFollowUp[],
  criteria: readonly string[],
  moved: ReadonlySet<string>
): MergedFinding => {
  if (isObserved(finding)) return finding
  const unfixed = answers.filter(({ id, status }) => id === finding.id && status !== 'fixed')
  const { blockingSeats: _, basis: _basis, cites: _cites, ...plain } = finding
  const own = basedOn(finding, criteria, moved)
  const given = unfixed.flatMap(answer => basedOn(answer, criteria, moved) ?? [])[0]

  const base: MergedFinding = !isBlocking(finding)
    ? finding
    : own !== undefined
      ? { ...plain, ...own }
      : given === undefined
        ? { ...plain, severity: 'minor' }
        : { ...plain, ...given }

  const judging = unfixed.flatMap(({ severity, seat, ...answer }) => {
    if (severity === undefined) return []
    const based = basedOn(answer, criteria, moved)

    return severityRank[severity] < severityRank[base.severity] && based === undefined
      ? []
      : [{ seat, severity, based }]
  })

  const worst = judging.reduce<(typeof judging)[number] | undefined>(
    (known, entry) =>
      known === undefined || severityRank[entry.severity] < severityRank[known.severity] ? entry : known,
    undefined
  )

  if (base === finding && (worst === undefined || worst.severity === finding.severity)) return finding
  const severity = worst?.severity ?? base.severity

  const raised =
    worst !== undefined && severityRank[worst.severity] < severityRank[base.severity] ? worst.based : undefined

  const { basis, cites } = base
  const kept = raised ?? (basis === undefined || cites === undefined ? undefined : { basis, cites })
  const seats = [...new Set([...finding.seats, ...judging.map(({ seat }) => seat)])]

  const blockingSeats = isBlocking({ severity })
    ? [
        ...new Set([
          ...blockingSeatsOf(finding),
          ...judging.flatMap(entry => (isBlocking({ severity: entry.severity }) ? [entry.seat] : []))
        ])
      ]
    : []

  return {
    ...plain,
    severity,
    ...(isBlocking({ severity }) ? kept : undefined),
    seats,
    ...(blockingSeats.length === 0 || blockingSeats.length === seats.length ? undefined : { blockingSeats })
  }
}

/** The out-of-scope case an earlier major or minor falls in, when every seat that finds it not fixed says it is in one. */
const earlierCaseOf = (finding: MergedFinding, answers: readonly SeatedFollowUp[], cases: readonly string[]) => {
  const items = answers.flatMap(answer =>
    answer.id === finding.id && answer.status !== 'fixed' ? [caseOf(cases, answer)] : []
  )

  return finding.severity === 'blocker' || items.includes(undefined) ? undefined : items[0]
}

/** Each part of the Task no acceptance criterion states that the scope seat found not done, as a minor. */
const gapFindings = (scope: ReviewedScope | undefined): readonly MergedFinding[] =>
  (scope?.gaps ?? []).map(line => ({
    id: `gap: ${line}`,
    severity: 'minor',
    file: '',
    line: 0,
    detail:
      'The reviewer found this part of the Task not done; no acceptance criterion states it, so it is reported, not blocking.',
    seats: [scopeSeat]
  }))

/** What a blocking finding breaks, as the review and the fix show it. */
export const basisNote = (finding: MergedFinding) =>
  !isBlocking(finding) || finding.basis === undefined
    ? ''
    : isObserved(finding)
      ? ` (Kitman observed: ${finding.basis.cause})`
      : ` (breaks ${finding.basis}: ${finding.cites ?? ''})`

const earlierNote = (finding: MergedFinding, earlierFindings?: Readonly<Record<string, EarlierFindingMark>>) => {
  const mark = earlierFindings?.[finding.id]

  return mark === undefined ? '' : ` (raised before: [${mark.verdict}](${mark.link}), fate: ${mark.fate})`
}

/** Each finding as a line; `based` shows what a blocking one breaks, which a finding kept apart never is. */
const findingLines = (
  findings: readonly MergedFinding[],
  based = false,
  earlierFindings?: Readonly<Record<string, EarlierFindingMark>>
) =>
  findings
    .map(
      finding =>
        `- **${finding.severity}** \`${finding.id}\` ${finding.detail}${based ? basisNote(finding) : ''}${earlierNote(finding, earlierFindings)} _(${finding.seats.join(', ')})_`
    )
    .join('\n')

type ReviewedParts = Pick<
  Reviewed,
  'summary' | 'findings' | 'followUps' | 'approvedFindings' | 'outOfScopeFindings' | 'scope' | 'earlierFindings'
>

/** The review as it is stored and posted. */
const reviewText = (
  {
    summary,
    findings,
    followUps,
    approvedFindings = [],
    outOfScopeFindings = [],
    scope,
    earlierFindings
  }: ReviewedParts,
  notRun: readonly string[]
) => {
  const reported = scope?.reported ?? []
  const outOfScope = scope?.outOfScope ?? []

  const shownOutOfScope = outOfScopeFindings.map(finding => ({
    ...finding,
    detail: inCase(finding.detail, finding.item)
  }))

  return [
    `**Kitman review.** ${summary}`,
    ...(reported.length === 0
      ? []
      : [`Out of scope by an answer, so reported, not blocking:\n${reported.map(item => `- ${item}`).join('\n')}`]),
    ...(notRun.length === 0
      ? []
      : [`Verify never ran these tests, so they are unverified:\n${notRun.map(item => `- ${item}`).join('\n')}`]),
    ...(findings.length === 0 ? [] : [findingLines(findings, true, earlierFindings)]),
    ...(approvedFindings.length === 0
      ? []
      : [
          `In code approved before, not blocking:\n${findingLines(
            approvedFindings.map(({ item, ...finding }) =>
              item === undefined ? finding : { ...finding, detail: inCase(finding.detail, item) }
            )
          )}`
        ]),
    ...(outOfScope.length + shownOutOfScope.length === 0
      ? []
      : [
          [
            'In a case the Task lists as Out of scope, so reported, not blocking:',
            ...outOfScope.map(({ part, item }) => `- ${inCase(part, item)}`),
            ...(shownOutOfScope.length === 0 ? [] : [findingLines(shownOutOfScope)])
          ].join('\n')
        ]),
    ...(followUps.length === 0
      ? []
      : [
          `Earlier findings:\n${followUps.map(entry => `- \`${entry.id}\` ${entry.status.replace('_', ' ')}`).join('\n')}`
        ])
  ].join('\n\n')
}

/** What a person is told of a Build that found nothing to do, naming a ChangeRequest it left open for them to close. */
const nothingNeeded = (built: typeof NothingToDo.Type) =>
  built.changeRequest === undefined
    ? `Nothing needed changing: ${built.summary}`
    : `Nothing needed changing, so close ${built.changeRequest.url}: ${built.summary}`

const fixBrief = (changeRequestId: string, findings: readonly MergedFinding[], unmet: readonly string[]) =>
  [
    `Fix what a review of ChangeRequest ${changeRequestId} found, on its branch:`,
    ...findings.map(finding => `- ${finding.id} (${finding.severity}): ${finding.detail}`),
    ...(unmet.length === 0 ? [] : ['Do what it found unmet:', ...unmet.map(item => `- ${item}`)])
  ].join('\n')

const reviewing = {
  input: Input,
  range: Ranged.annotate({ description: 'The commits the review diffs.' }),
  checks: Checked.annotate({ description: "The head's checks." })
}

/** Pins the commits the review diffs, before anything reads them, so an approval approves the head the seats read. */
export const ranged = step('ranged', {
  payload: { input: Input },
  success: Ranged,
  error: Schema.Union([ReviewTargetMissing, ReviewBaseUnpinned, ReviewDiffEmpty]),
  run: ({ input }) =>
    Effect.gen(function* () {
      const range = yield* pinnedRange(input)

      if (range.base === range.head)
        return yield* new ReviewDiffEmpty({
          message: `Base and head are both commit ${range.head}, so the diff is empty: give the base the change is to merge into`
        })

      return range
    })
})

/** Verifies a ChangeRequest's head, reusing the evidence Kitman holds for its tree, beside the checks its caller names. */
export const checked = step('checked', {
  payload: { input: Input, range: reviewing.range },
  success: Checked,
  run: ({ input, range }) =>
    Effect.gen(function* () {
      const verified =
        input.changeRequestId === undefined
          ? { failing: [], notRun: [] }
          : yield* verifyHead('verify', range.head, landingTierOf(range))

      return new Checked({
        failing: [...new Set([...(input.failing ?? []), ...verified.failing])],
        notRun: [...new Set([...(input.notRun ?? []), ...verified.notRun])]
      })
    })
})

export const seated = step('seated', {
  payload: {
    ...reviewing,
    seat: ReviewSeat,
    reviewers: Schema.Int.annotate({ description: 'How many seats review.' })
  },
  success: SeatOutput,
  key: ({ seat }) => seat.name,
  run: ({ input, range, checks, seat, reviewers }) =>
    Effect.gen(function* () {
      const review = yield* agent(seat.name)('review', {
        prompt: promptFor(seat, reviewers, range, input, checks),
        output: SeatOutput,
        ...(input.round === undefined ? undefined : { round: input.round })
      })

      return review
    })
})

/**
 * Merges the seats' findings into one review, carries and withdraws an earlier review's, stores it, and approves a
 * ChangeRequest's head that nothing blocks.
 */
export const judged = step('judged', {
  payload: {
    ...reviewing,
    outputs: Schema.Array(Schema.Struct({ seat: Schema.String, output: PanelOutput })).annotate({
      description: "Each seat's review, in the seats' order, and what the program found itself."
    }),
    repoBindingId: Schema.optionalKey(Schema.String).annotate({
      description: 'This Run repository id, used to search earlier review findings in the same repository.'
    }),
    excludeRootRunId: Schema.optionalKey(Schema.String).annotate({
      description: "This Run lineage's root Run id, excluded from earlier review finding search."
    })
  },
  success: Reviewed,
  run: ({ input, range, checks: { failing, notRun }, outputs, repoBindingId, excludeRootRunId }) =>
    Effect.gen(function* () {
      const earlier = earlierOf(input)
      const cases = casesOf(input)
      const criteria = reviewCriteriaOf(input)
      const moved = movedOf(input)
      const earlierById = new Map(earlier.map(finding => [finding.id, finding]))

      const answers = outputs.flatMap(({ seat, output }) =>
        (output.followUps ?? []).flatMap(answer =>
          earlierById.get(answer.id)?.subject === undefined ? [{ ...answer, seat }] : []
        )
      )

      const answered = followUpsOf(earlier, answers)

      const standing = new Set(answered.flatMap(entry => (entry.status === 'fixed' ? [] : [entry.id])))

      const given = outputs.flatMap(({ output }) => output.verdicts ?? [])

      const settled = settleRound({ findings: earlier, rebuttals: input.rebuttals ?? [], verdicts: given })

      const withdrawn = new Set(settled.withdrawn.map(entry => entry.finding.id))

      const open = new Map(
        [...earlierById].flatMap(([id, finding]) =>
          standing.has(id) && !withdrawn.has(id) ? [[id, currentOf(finding, answers, criteria, moved)] as const] : []
        )
      )

      const movedApart = new Map<string, OutOfScopeFinding>()

      for (const [id, finding] of open) {
        const item = earlierCaseOf(finding, answers, cases)

        if (item === undefined) continue
        open.delete(id)

        for (const apart of keptApart(finding, item)) movedApart.set(id, apart)
      }

      const followUps = answered.filter(({ id }) => !withdrawn.has(id) && earlierById.get(id)?.subject === undefined)

      const sinceApproval = input.approved !== undefined && input.files === undefined

      const groupOf = (finding: PanelFinding) => {
        const approved = sinceApproval && finding.approvedCode === true

        if (caseOf(cases, finding) !== undefined)
          return finding.severity === 'blocker'
            ? ('fresh' as const)
            : approved
              ? ('approvedApart' as const)
              : ('outOfScope' as const)

        return approved ? ('approvedCode' as const) : ('fresh' as const)
      }

      const keepsSeverity = (finding: PanelFinding) => {
        const group = groupOf(finding)

        return group === 'outOfScope' || group === 'approvedApart'
      }

      const listedApart = [
        ...(input.outOfScopeFindings ?? []).filter(finding => cases.includes(finding.item)),
        ...movedApart.values()
      ]

      const unfixedOn = (finding: PanelFinding) => {
        const before = earlierById.get(findingId(finding))

        return before !== undefined && (standing.has(before.id) || withdrawn.has(before.id)) ? before : undefined
      }

      const saysAgain = (before: MergedFinding, finding: PanelFinding) =>
        [finding.detail, detailOf(finding.detail, finding.rule, finding.checked ?? [])].some(text =>
          problemsOf(before.detail).includes(text.trim())
        )

      const isNew = (finding: PanelFinding) => {
        const before = unfixedOn(finding)

        return (
          before === undefined ||
          movedApart.has(before.id) ||
          severityRank[finding.severity] < severityRank[before.severity] ||
          (finding.subject === undefined &&
            finding.severity === 'blocker' &&
            (withdrawn.has(before.id) || caseOf(cases, finding) !== undefined) &&
            !saysAgain(before, finding))
        )
      }

      // Nothing out of scope blocks, so only an unfixed finding's own words, said no worse, are left out.
      const isNewApart = (finding: PanelFinding) => {
        const before = unfixedOn(finding)

        return (
          before === undefined ||
          movedApart.has(before.id) ||
          severityRank[finding.severity] < severityRank[before.severity] ||
          !saysAgain(before, finding)
        )
      }

      const seatFindings = (holds: (finding: PanelFinding) => boolean) =>
        Object.fromEntries(
          outputs.map(({ seat, output }) => [
            seat,
            output.findings
              .map(finding => groundedSeat(finding, criteria, moved))
              .map(finding => (fixRound(input) && !keepsSeverity(finding) ? outsideFixAsMinor(finding) : finding))
              .filter(holds)
          ])
        )

      const takenIds = new Set(earlierById.keys())

      const merged = (holds: (finding: PanelFinding) => boolean) =>
        groupedByRule(
          seatFindings(finding => isNew(finding) && holds(finding)),
          cases,
          takenIds
        )

      const ownFinding = (finding: MergedFinding) => {
        const id = ownId(finding.id, takenIds)

        takenIds.add(id)

        return { ...finding, id }
      }

      // A different blocker, no worse, on an earlier finding's line is its own finding, which that one's fix or rebuttal does not settle.
      const fresh = merged(finding => groupOf(finding) === 'fresh').map(finding => {
        const before = open.get(finding.id)
        const rebutted = earlierById.get(finding.id)
        const worse = (than: MergedFinding) => severityRank[finding.severity] < severityRank[than.severity]

        if (before !== undefined && before.subject !== undefined) return finding

        if (before !== undefined) return worse(before) ? withEarlier(finding, before) : ownFinding(finding)

        return rebutted !== undefined && withdrawn.has(rebutted.id) && !worse(rebutted) ? ownFinding(finding) : finding
      })

      const freshIds = new Set(fresh.map(finding => finding.id))

      const apartOf = (group: 'outOfScope' | 'approvedApart') =>
        Object.entries(seatFindings(finding => groupOf(finding) === group && isNewApart(finding))).flatMap(
          ([seat, found]) =>
            found.flatMap(finding =>
              keptApart(
                {
                  ...unmarked(finding),
                  id: findingId(finding),
                  detail: detailOf(finding.detail, finding.rule, finding.checked ?? []),
                  seats: [seat],
                  problem: finding.detail
                },
                caseOf(cases, finding) ?? ''
              )
            )
        )

      const approvedInScope = merged(finding => groupOf(finding) === 'approvedCode')

      const approvedFindings: readonly ApprovedFinding[] = [
        ...approvedInScope,
        ...distinctApart(apartOf('approvedApart'), new Set(approvedInScope.map(finding => finding.id)))
      ]

      const outOfScopeFindings = distinctApart([...listedApart, ...apartOf('outOfScope')])

      const reviewedFindings = [...[...open.values()].filter(finding => !freshIds.has(finding.id)), ...fresh]

      // An accepted rebuttal settles the earlier finding, not the new one that shares its id.
      const verdicts = given.map(verdict =>
        freshIds.has(verdict.findingId) ? { ...verdict, accepted: false } : verdict
      )

      const seatScope = outputs.find(({ seat }) => seat === scopeSeat)?.output.scope
      const split = seatScope === undefined ? undefined : splitSeatScope(seatScope, input)
      const judgedScope = split?.scope

      const carried = carriedScope(
        judgedScope,
        earlierScope(input),
        cases,
        criteriaOf(input),
        afterMergeCriteriaOf(input),
        input.taskCriteria
      )

      const gapped = wholeChange(input)
        ? withMoved(
            withGaps(
              withAfterMerge(withUnjudged(carried, requiredCriteriaOf(input)), afterMergeCriteriaOf(input)),
              criteria,
              criteriaOf(input),
              input.taskCriteria !== undefined
            ),
            input,
            split?.dropped ?? false
          )
        : undefined

      const scope =
        gapped === undefined || input.taskCriteria === undefined || judgedScope === undefined
          ? gapped
          : {
              ...gapped,
              judged: {
                head: range.head,
                // A criterion the seat left out is unmet by the program, not judged by the seat.
                criteria: input.taskCriteria.filter(
                  criterion => !unjudgedOf(carried, requiredCriteriaOf(input)).includes(criterion)
                )
              }
            }

      const findings = [...reviewedFindings, ...gapFindings(scope)]
      const blockers = findings.filter(isBlocking)

      // A seat's own summary is kept only when nothing blocks, so it cannot contradict the verdict.
      const summary =
        blockers.length > 0
          ? `Blocking: fix ${blockers.map(finding => finding.id).join(', ')} before merging.`
          : scope?.met === false
            ? 'Not ready: the change does not yet do what was asked.'
            : failing.length > 0
              ? `Not ready: ${failing.join(', ')} fails on this head.`
              : notRun.length > 0
                ? 'Not ready: verify never ran some of its tests, so they are unverified.'
                : findings.length === 0
                  ? sinceApproval
                    ? `No findings in what changed since ${input.approved}: nothing stands in the way of merging.`
                    : outOfScopeFindings.length > 0
                      ? 'No findings in scope: nothing stands in the way of merging.'
                      : 'No findings: nothing stands in the way of merging.'
                  : ['Can merge: nothing blocks it.', ...outputs.map(({ output }) => output.summary)].join(' ')

      const apart = {
        ...(approvedFindings.length === 0 ? undefined : { approvedFindings }),
        ...(outOfScopeFindings.length === 0 ? undefined : { outOfScopeFindings })
      }

      const withdrawnEntries = settled.withdrawn
        .filter(entry => !freshIds.has(entry.finding.id))
        .map(entry => ({ findingId: entry.finding.id, reason: entry.rebuttal.reason }))

      const earlierMarks = yield* earlierFindingMarks({
        findings,
        repoBindingId,
        excludeRootRunId
      })

      const earlierFindings = earlierMarks.size === 0 ? undefined : Object.fromEntries(earlierMarks)

      const artifactFindings = findings.map(finding => {
        const mark = earlierMarks.get(finding.id)

        return mark === undefined ? finding : { ...finding, earlier: mark }
      })

      const parts: ReviewedParts = {
        summary,
        findings,
        followUps,
        ...apart,
        ...(scope === undefined ? undefined : { scope }),
        ...(earlierFindings === undefined ? undefined : { earlierFindings })
      }

      const stored = yield* artifact('findings', {
        kind: 'review-findings',
        title: 'Review findings',
        text: reviewText(parts, notRun),
        data: {
          findings: artifactFindings,
          followUps,
          ...(withdrawnEntries.length === 0 ? undefined : { withdrawn: withdrawnEntries }),
          ...apart,
          ...(scope === undefined ? undefined : { scope: { outOfScope: scope.outOfScope ?? [] } })
        }
      })

      const { changeRequestId } = input
      const blocking = blockers.length > 0

      const approval =
        changeRequestId === undefined || blocking || scope?.met === false || failing.length > 0 || notRun.length > 0
          ? undefined
          : yield* approveChangeRequest('approve', { changeRequestId, head: range.head, summary }).pipe(
              Effect.map(result =>
                result.approved
                  ? { head: range.head, approved: true }
                  : { head: range.head, approved: false, reason: result.reason }
              )
            )

      return new Reviewed({
        ...parts,
        verdicts,
        blocking,
        artifactId: stored.artifactId,
        ...(failing.length === 0 ? undefined : { failing }),
        ...(approval === undefined ? undefined : { approval }),
        fresh: [...freshIds]
      })
    })
})

/** Asks what to do with a ChangeRequest's review, unless its Input says, and does it. */
export const followedUp = step('followedUp', {
  payload: {
    ...reviewing,
    // `reviewed` holds what still stands of it, and a visit's journal entry is capped.
    input: Input.mapFields(Struct.omit(['earlier'])),
    changeRequestId: Schema.String,
    reviewed: Reviewed.annotate({ description: 'The review to follow up.' })
  },
  success: Schema.Union([Posted, Fixed, Built, Done]),
  run: ({ input, range, checks: { notRun }, changeRequestId, reviewed }) =>
    Effect.gen(function* () {
      const { summary, findings, outOfScopeFindings = [], scope } = reviewed

      const blockers = findings.filter(finding => finding.severity === 'blocker').length
      const majors = findings.filter(finding => finding.severity === 'major').length
      const minors = findings.filter(finding => finding.severity === 'minor').length
      const unmetCount = scope?.unmet.length ?? 0

      const answer: NextOptionId =
        input.next !== undefined
          ? nextChoiceId[input.next]
          : yield* ask('next', {
              question: `${summary}\n\nWhat next?`,
              body: [
                decisionTable(
                  ['Metric', 'Count'],
                  [
                    ['Blockers', String(blockers)],
                    ['Majors', String(majors)],
                    ['Minors', String(minors)],
                    ['Unmet scope', String(unmetCount)],
                    ['Tests not run', String(notRun.length)]
                  ]
                ),
                ...(findings.length === 0
                  ? []
                  : [
                      decisionTable(
                        ['Severity', 'Location', 'Detail'],
                        findings.map(finding => [finding.severity, finding.id, finding.detail])
                      )
                    ]),
                ...(notRun.length === 0
                  ? []
                  : [
                      decisionTable(
                        ['Not run'],
                        notRun.map(item => [item])
                      )
                    ])
              ],
              options: [
                {
                  id: 'post',
                  label: 'Post to the ChangeRequest',
                  action: 'Post findings',
                  consequence: 'Comments the findings on the ChangeRequest.'
                },
                {
                  id: 'fix_here',
                  label: 'Fix here',
                  action: 'Fix here',
                  consequence: 'A Build fixes them and pushes to this ChangeRequest.'
                },
                {
                  id: 'build_from_it',
                  label: 'Build from it',
                  action: 'Build from it',
                  consequence: 'A Build fixes them in a new ChangeRequest.'
                },
                {
                  id: 'done',
                  label: 'Done',
                  consequence: 'Keeps the review as an artifact and stops.'
                }
              ],
              recommendation: {
                option: reviewed.blocking ? 'fix_here' : notRun.length > 0 ? 'post' : 'done',
                why: reviewed.blocking
                  ? 'A blocking finding stops the merge, and fixing it here is the shortest way through.'
                  : notRun.length > 0
                    ? 'Verify never ran some of its tests, so whoever merges it needs to know to run them first.'
                    : 'Nothing blocks the merge, so the findings can wait in the Run.'
              },
              unanswered: { applies: 'done', on: '1 hour' }
            })

      const choice = nextChoiceOf(answer)

      switch (answer) {
        case 'post': {
          yield* comment('post', { changeRequestId, body: reviewText(reviewed, notRun), summary: 'kitman-review' })

          // Earlier findings were anchored by the Run that found them; the summary carries them all.
          const anchors = findings.flatMap(finding =>
            !reviewed.fresh.includes(finding.id) || finding.subject !== undefined || finding.line < 1
              ? []
              : [{ file: finding.file, line: finding.line, body: `**${finding.severity}:** ${finding.detail}` }]
          )

          if (anchors.length === 0) return new Posted({ choice })

          // A line outside the diff refuses the lot; the summary comment still carries every finding.
          return yield* comment('anchors', { changeRequestId, body: '', anchors }).pipe(
            Effect.map(() => new Posted({ choice })),
            Effect.catchTag('StepFailed', error =>
              Effect.succeed(
                new Posted({ choice, detail: `Posted the summary; the line comments failed: ${error.reason}` })
              )
            )
          )
        }

        case 'fix_here':
          return yield* call('fix', buildLoop(), {
            words: fixBrief(changeRequestId, findings, scope?.unmet ?? []),
            changeRequestId,
            maxRounds: 2,
            reviewed: range.head,
            ...(findings.length === 0 ? undefined : { earlier: findings }),
            ...(outOfScopeFindings.length === 0 ? undefined : { outOfScopeFindings }),
            ...(scope === undefined ? undefined : { scope }),
            ...ownDeliveryTarget(input)
          }).pipe(
            Effect.map(fixed =>
              isNothingToDo(fixed)
                ? new Done({ choice, detail: nothingNeeded(fixed) })
                : new Fixed({
                    choice,
                    detail: fixed.settled ? 'Fixed and pushed' : `Pushed; left: ${fixed.unsettled.join('; ')}`
                  })
            ),
            Effect.catchTag('ChildFailed', failed => Effect.succeed(new Done({ choice, detail: failed.reason })))
          )
        case 'build_from_it':
          return yield* call('build', buildLoop(), {
            words: fixBrief(changeRequestId, findings, scope?.unmet ?? []),
            ...ownDeliveryTarget(input)
          }).pipe(
            Effect.map(built =>
              isNothingToDo(built)
                ? new Done({ choice, detail: nothingNeeded(built) })
                : new Built({ choice, detail: built.changeRequest.url })
            ),
            Effect.catchTag('ChildFailed', failed => Effect.succeed(new Done({ choice, detail: failed.reason })))
          )
        case 'done':
          return new Done({ choice, detail: 'The review is kept as an artifact' })
      }
    })
})

/** The Loop's Output: the review, and what followed it on a ChangeRequest. */
const outputOf = (
  input: typeof Input.Type,
  reviewed: Reviewed,
  followed?: Posted | Fixed | Built | Done
): typeof Output.Type => ({
  summary: reviewed.summary,
  findings: reviewed.findings,
  followUps: reviewed.followUps,
  verdicts: reviewed.verdicts,
  blocking: reviewed.blocking,
  artifactId: reviewed.artifactId,
  ...(reviewed.approvedFindings === undefined ? undefined : { approvedFindings: reviewed.approvedFindings }),
  ...(reviewed.outOfScopeFindings === undefined ? undefined : { outOfScopeFindings: reviewed.outOfScopeFindings }),
  ...(reviewed.scope === undefined ? undefined : { scope: reviewed.scope }),
  ...(reviewed.failing === undefined ? undefined : { failing: reviewed.failing }),
  ...(input.deliversTo === undefined ? undefined : { deliversTo: input.deliversTo }),
  ...(reviewed.approval === undefined ? undefined : { approval: reviewed.approval }),
  ...(followed === undefined
    ? undefined
    : {
        next: { choice: followed.choice, ...(followed.detail === undefined ? undefined : { detail: followed.detail }) }
      })
})

/**
 * Reviews a ChangeRequest or a revision range: pins it, checks its head, seats its reviewers, or on a fix the scope
 * seat alone, judges and follows up.
 */
export default defineLoop({
  id: 'review',
  version: '4.7.0',
  intent: {
    goal: 'Review the ChangeRequest or revision range it was given and return the findings.',
    doneWhen: [
      "The Output's `summary` and `findings` give the review, and `blocking` says whether anything blocks the change."
    ]
  },
  title: 'Review',
  description: 'Reviews a ChangeRequest or revision range with two reviewers and writes one review.',
  role: 'review',
  input: Input,
  output: Output,
  agents: { 'code-review': 'code-reviewer', quality: 'quality-reviewer' },
  checkout: 'read',
  // Build's, for Fix here and Build from it.
  capabilities: [
    'agent_work',
    'post_comment',
    'ask',
    'call',
    'verify',
    'change_request',
    'write_back',
    'read_change_request',
    'merge_change_request',
    'approve_change_request'
  ],
  calls: (): readonly CalledLoop[] => [build],
  offers: [
    { id: 'build', title: 'Build from it', loop: 'build' },
    { id: 'review', title: 'Review again', loop: 'review' }
  ],
  run: input =>
    Effect.gen(function* () {
      const seats = yield* panelFor(input)
      const range = yield* ranged({ input })

      const runSeats = (checks: Checked, seatInput: typeof Input.Type) =>
        Effect.forEach(
          seats,
          seat =>
            Effect.map(seated({ input: seatInput, range, checks, seat, reviewers: seats.length }), output => ({
              seat: seat.name,
              output
            })),
          { concurrency: 'unbounded' }
        )

      const [checks, outputs] =
        input.changeRequestId !== undefined
          ? yield* Effect.all(
              [
                checked({ input, range }),
                runSeats(new Checked({ failing: input.failing ?? [], notRun: input.notRun ?? [] }), {
                  ...input,
                  verifying: true
                })
              ],
              { concurrency: 'unbounded' }
            )
          : yield* Effect.gen(function* () {
              const verified = yield* checked({ input, range })

              return [verified, yield* runSeats(verified, input)] as const
            })

      const context = yield* runContext
      const repoBindingId = contextField(context, 'repository')?.repoBinding.id

      const excludeRootRunId = contextField(context, 'rootRunId') ?? contextField(context, 'runId')

      const reviewed = yield* judged({
        input,
        range,
        checks,
        outputs,
        ...(repoBindingId === undefined ? undefined : { repoBindingId }),
        ...(excludeRootRunId === undefined ? undefined : { excludeRootRunId })
      })

      const { changeRequestId } = input

      if (changeRequestId === undefined) return outputOf(input, reviewed)

      const followed = yield* followedUp({ input, range, checks, changeRequestId, reviewed })

      return outputOf(input, reviewed, followed)
    })
})

export { Input as ReviewInput, Output as ReviewOutput }
