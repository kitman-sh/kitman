import { Timestamp } from '@kitman/core/common'
import {
  type ArtifactBlock,
  type BeforeAfterBlock,
  type BeforeAfterPair,
  type ChartBlock,
  type DecisionDeclaration,
  type DecisionOption,
  type DecisionRefusal,
  type DiffBlock,
  DraftedAnswer,
  type ImageBlock,
  type PmQuestionKind,
  type QuestionBlock,
  readDecisionDeclaration,
  type TableBlock,
  type UnansweredRule
} from '@kitman/core/decision-question'
import type { AnswerSchemaOf } from '@kitman/core/question-answer'
import * as RuntimeType from '@kitman/core/runtime-type'
import { parseDate } from '@kitman/core/time'
import * as Duration from 'effect/Duration'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type { RunFile } from './activities'

/** An ISO time, or a Duration from when the Question opens. */
type Moment = string | Exclude<Duration.Input, string>

/** What happens while nobody answers: it waits, or the option `applies` is taken `on` an ISO time, or that long after it opens. */
export type UnansweredDecision<Id extends string> =
  | { readonly waits: true }
  | { readonly applies: Id; readonly on: Moment }

/** Lets a person's reply become a drafted option, which answers the `ask` as `{ drafted }`. */
export type DecisionDrafts = { readonly schema: AnswerSchemaOf<unknown> }

type DecisionTerms<Id extends string, Drafts extends DecisionDrafts | undefined> = {
  readonly question: string
  /** What a person decides from, as `blocks` builds it, with what full auto relies on when it takes an option. */
  readonly body?: readonly QuestionBlock[]
  /** Never on a `humanOnly` decision, nor on an `irreversible` or `person_approval` kind. Waits when left out. */
  readonly unanswered?: UnansweredDecision<NoInfer<Id>>
  /** The option a full-auto Team takes at once, asking nobody. */
  readonly auto?: NoInfer<Id>
  /** The option a full-auto Team takes at once while nobody attends the Run. */
  readonly unattendedAuto?: NoInfer<Id>
  readonly kind?: PmQuestionKind
  /** Ids of Tasks it holds besides the Run's own and those that depend on it. */
  readonly holds?: readonly string[]
  readonly drafts?: Drafts
  /** The Agent that answers replies to it. */
  readonly replyAgent?: string
  /** Only a person may answer it: no agent, unanswered rule or full auto does. */
  readonly humanOnly?: boolean
  /** The user id of one person who can see the Run, who alone is told and may answer it, besides admins. */
  readonly to?: string
}

/** A decision answered with one of its options. */
export type OptionsDecision<
  Options extends readonly DecisionOption[],
  Drafts extends DecisionDrafts | undefined = undefined
> = DecisionTerms<Options[number]['id'], Drafts> & {
  readonly options: Options
  readonly answer?: never
  readonly recommendation: { readonly option: NoInfer<Options[number]['id']>; readonly why: string }
}

/** A decision answered with a value its `answer` schema takes, or one of its options when it has some. */
export type StructuredDecision<
  A,
  Options extends readonly DecisionOption[] = readonly [],
  Drafts extends DecisionDrafts | undefined = undefined
> = DecisionTerms<Options[number]['id'], Drafts> & {
  readonly options?: Options
  readonly answer: AnswerSchemaOf<A>
  readonly recommendation:
    | { readonly option: NoInfer<Options[number]['id']>; readonly why: string }
    | { readonly value: NoInfer<A>; readonly why: string }
    | { readonly informationOnly: true; readonly why: string }
}

/** A decision as `ask` and `openQuestion` read it, whatever its options and answer. */
export type AnyDecision =
  | OptionsDecision<readonly DecisionOption[], DecisionDrafts | undefined>
  | StructuredDecision<unknown, readonly DecisionOption[], DecisionDrafts | undefined>

/** The answer that picked an option drafted from a person's reply. */
export const DraftedDecision = Schema.Struct({ drafted: DraftedAnswer })

export type DraftedDecision = typeof DraftedDecision.Type

/** What `ask` gives beyond the declared answers: a drafted option, only when the decision takes drafts. */
export type DraftedWith<Drafts> = Drafts extends DecisionDrafts ? DraftedDecision : never

const isTimestamp = Schema.is(Timestamp)

/** The time `on` names, from `now` when it is a Duration; undefined when it names none. */
const timeOf = (on: Moment, now: Date) => {
  if (RuntimeType.isString(on) && isTimestamp(on)) return on

  // SAFETY: `fromInput` gives none for a string that is no Duration.
  const after = Duration.fromInput(on as Duration.Input)

  return Option.isNone(after) ? undefined : parseDate(now.getTime() + Duration.toMillis(after.value))?.toISOString()
}

const unansweredFrom = (
  unanswered: UnansweredDecision<string>,
  now: Date
): { readonly rule: UnansweredRule } | { readonly problem: string } => {
  if ('waits' in unanswered) return { rule: { waits: true } }

  const on = timeOf(unanswered.on, now)

  return on === undefined
    ? {
        problem: 'unanswered.on is neither an ISO time nor a finite Duration'
      }
    : { rule: { applies: unanswered.applies, on } }
}

/** The decision Kitman stores, opened at `now`, or the first rule it breaks that needs nothing but the decision. */
export const declaredDecision = (
  asked: AnyDecision,
  now: Date
): { readonly decision: DecisionDeclaration } | DecisionRefusal => {
  const unanswered = asked.unanswered === undefined ? undefined : unansweredFrom(asked.unanswered, now)

  if (unanswered !== undefined && 'problem' in unanswered)
    return { rule: 'decision_shape', problem: unanswered.problem }

  return readDecisionDeclaration({
    ...(asked.options === undefined ? undefined : { options: asked.options }),
    ...(asked.answer === undefined ? undefined : { answerSchema: asked.answer }),
    // SAFETY: `readDecisionDeclaration` decodes it, refusing a value that is not JSON.
    recommendation: asked.recommendation as DecisionDeclaration['recommendation'],
    ...(asked.body === undefined ? undefined : { blocks: asked.body }),
    ...(asked.kind === undefined ? undefined : { kind: asked.kind }),
    ...(asked.auto === undefined ? undefined : { auto: asked.auto }),
    ...(asked.unattendedAuto === undefined ? undefined : { unattendedAuto: asked.unattendedAuto }),
    ...(unanswered === undefined ? undefined : { unanswered: unanswered.rule }),
    ...(asked.holds === undefined ? undefined : { holds: asked.holds }),
    ...(asked.drafts === undefined ? undefined : { drafts: asked.drafts }),
    ...(asked.replyAgent === undefined ? undefined : { replyAgent: asked.replyAgent })
  })
}

/** A target in one variant, before and after a change: a side with no Run File was not captured. */
export type BeforeAfter = Omit<(typeof BeforeAfterPair)['Type'], 'before' | 'after'> & {
  readonly before?: RunFile
  readonly after?: RunFile
}

/** Builds what a decision shows beside its question, in its `body` or an option's `preview`. */
export const blocks = {
  image: (runFile: RunFile, caption: string): (typeof ImageBlock)['Type'] => ({
    kind: 'image',
    runFileId: runFile.id,
    caption
  }),
  /** Every row has one cell per column. */
  table: (table: {
    readonly columns: readonly string[]
    readonly rows: readonly (readonly string[])[]
  }): (typeof TableBlock)['Type'] => ({ kind: 'table', columns: table.columns, rows: table.rows }),
  chart: (chart: Omit<(typeof ChartBlock)['Type'], 'kind'>): (typeof ChartBlock)['Type'] => ({
    kind: 'chart',
    type: chart.type,
    unit: chart.unit,
    series: chart.series
  }),
  beforeAfter: (pairs: readonly BeforeAfter[]): (typeof BeforeAfterBlock)['Type'] => ({
    kind: 'before-after',
    pairs: pairs.map(({ before, after, ...pair }) => ({
      ...pair,
      ...(before === undefined ? undefined : { before: before.id }),
      ...(after === undefined ? undefined : { after: after.id })
    }))
  }),
  /** The ChangeRequest's diff, of `paths` alone when given. */
  diff: (changeRequestId: string, paths?: readonly string[]): (typeof DiffBlock)['Type'] => ({
    kind: 'diff',
    changeRequestId,
    ...(paths === undefined ? undefined : { paths })
  }),
  /** An HTML Run File, shown in a sandboxed frame. */
  artifact: (runFile: RunFile, title: string): (typeof ArtifactBlock)['Type'] => ({
    kind: 'artifact',
    runFileId: runFile.id,
    title
  })
}
