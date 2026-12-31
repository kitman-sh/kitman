import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'
import { encodeJsonStringSync } from './json'
import { AnswerSchemaJson, answerProblem, decodeAnswerSchema, type AnswerSchema } from './question-answer'
import { isDate } from './schema'

/** The decisions a Question can be: a PM's hand-on kinds, a matter of taste, or a direction only a person sets. */
export const PmQuestionKinds = [
  'mission_scope',
  'irreversible',
  'person_approval',
  'deadline',
  'taste',
  'direction'
] as const

export type PmQuestionKind = (typeof PmQuestionKinds)[number]

export const PmQuestionKind = Schema.Literals(PmQuestionKinds)

/** A PM's Question metadata carried alongside a Question or decision on the wire. */
export const PmQuestionRequest = Schema.Struct({
  kind: PmQuestionKind,
  recommendation: Schema.String,
  reason: Schema.String,
  /** The Mission it is about, whose lead it goes to first; the asking Run's Mission when left out. */
  missionId: Schema.optionalKey(Schema.String),
  /**
   * The target date of that Mission it is about, as YYYY-MM-DD; with `mayMove` a later date answers it too, besides
   * its options, and only a person may answer it.
   */
  deadline: Schema.optionalKey(Schema.Struct({ targetDate: Schema.String.check(isDate), mayMove: Schema.Boolean }))
})

export type PmQuestionRequest = (typeof PmQuestionRequest)['Type']

/** The kinds a Question settles nothing on by itself: an `unanswered` rule may not apply an option to one. */
export const kindsAPersonSettles: readonly PmQuestionKind[] = ['irreversible', 'person_approval']

/** The contract a Question was asked in: the old one until ask-cutover deletes it, or the decision schema. */
export const QuestionContracts = ['legacy', 'decision'] as const

export type QuestionContract = (typeof QuestionContracts)[number]

/** An option's id, unique within its Question: the answer that picks it. Lowercase words joined by `-` or `_`. */
export const DecisionOptionId = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(64),
  Schema.isPattern(new RegExp('^[a-z0-9]+(?:[-_][a-z0-9]+)*$', 'u'))
)

const Text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000))

const ShortText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))

export const tableCellMaxLength = 1000

const Cell = Schema.String.check(Schema.isMaxLength(tableCellMaxLength))

export const ImageBlock = Schema.Struct({ kind: Schema.Literal('image'), runFileId: Id, caption: Text })

export const TableBlock = Schema.Struct({
  kind: Schema.Literal('table'),
  columns: Schema.Array(Cell).check(Schema.isMinLength(1)),
  rows: Schema.Array(Schema.Array(Cell))
}).check(
  Schema.makeFilter(
    table => table.rows.every(row => row.length === table.columns.length) || 'every table row has one cell per column'
  )
)

export const ChartPoint = Schema.Struct({ x: Schema.Union([Schema.String, Schema.Finite]), y: Schema.Finite })

export const ChartBlock = Schema.Struct({
  kind: Schema.Literal('chart'),
  type: Schema.Literals(['bar', 'line']),
  unit: Schema.String.check(Schema.isMaxLength(40)),
  series: Schema.Array(Schema.Struct({ name: ShortText, points: Schema.Array(ChartPoint) })).check(
    Schema.isMinLength(1)
  )
})

export const BeforeAfterPair = Schema.Struct({
  target: ShortText,
  variant: ShortText,
  before: Schema.optionalKey(Id),
  after: Schema.optionalKey(Id),
  note: Schema.optionalKey(Text)
})

export const BeforeAfterBlock = Schema.Struct({
  kind: Schema.Literal('before-after'),
  pairs: Schema.Array(BeforeAfterPair).check(Schema.isMinLength(1))
})

export const DiffBlock = Schema.Struct({
  kind: Schema.Literal('diff'),
  changeRequestId: Id,
  paths: Schema.optionalKey(Schema.Array(ShortText).check(Schema.isMinLength(1)))
})

/** An HTML Run File, shown in a frame of the Workspace's `artifactHeight`. */
export const ArtifactBlock = Schema.Struct({ kind: Schema.Literal('artifact'), runFileId: Id, title: ShortText })

/** What a decision shows beside its prompt, typed by `kind`. */
export const QuestionBlock = Schema.Union([
  ImageBlock,
  TableBlock,
  ChartBlock,
  BeforeAfterBlock,
  DiffBlock,
  ArtifactBlock
])

export type QuestionBlock = (typeof QuestionBlock)['Type']

export const DecisionOption = Schema.Struct({
  id: DecisionOptionId,
  label: ShortText,
  /** What choosing it does. */
  consequence: Text,
  preview: Schema.optionalKey(QuestionBlock),
  /** The button's words, such as `Merge`. */
  action: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(60)))
})

export type DecisionOption = (typeof DecisionOption)['Type']

/** An option its asker drafted in the conversation, after the Question opened: the message that brought it. */
export const DraftedOption = Schema.Struct({
  ...DecisionOption.fields,
  drafted: Schema.Struct({ fromMessageId: Id })
})

export type DraftedOption = (typeof DraftedOption)['Type']

/** What an asker drafts: Kitman gives it its id. */
export const OptionDraft = Schema.Struct({
  label: DecisionOption.fields.label,
  consequence: DecisionOption.fields.consequence,
  preview: DecisionOption.fields.preview
})

export type OptionDraft = (typeof OptionDraft)['Type']

/** The answer that picked a drafted option, whole, since its asker never declared the option. */
export const DraftedAnswer = Schema.Struct({
  optionId: DecisionOptionId,
  label: DecisionOption.fields.label,
  consequence: DecisionOption.fields.consequence
})

export type DraftedAnswer = (typeof DraftedAnswer)['Type']

/** An answer in words: a drafted option's own, whose id alone says nothing, else the answer as given. */
export const answerWords = (answer: { readonly value: string; readonly drafted?: DraftedAnswer }) =>
  answer.drafted === undefined ? answer.value : `${answer.drafted.label}: ${answer.drafted.consequence}`

/** The asker's recommendation: an option, a structured answer its schema decodes, or none because it asks for information. */
export const DecisionRecommendation = Schema.Union([
  Schema.Struct({ option: DecisionOptionId, why: Text }),
  Schema.Struct({ value: Schema.Json, why: Text }),
  Schema.Struct({ informationOnly: Schema.Literal(true), why: Text })
])

export type DecisionRecommendation = (typeof DecisionRecommendation)['Type']

/** What happens while nobody answers: it waits, or the option `applies` is taken `on` that time. */
export const UnansweredRule = Schema.Union([
  Schema.Struct({ waits: Schema.Literal(true) }),
  Schema.Struct({ applies: DecisionOptionId, on: Timestamp })
])

export type UnansweredRule = (typeof UnansweredRule)['Type']

const decisionBodyFields = {
  options: Schema.optionalKey(Schema.Array(DecisionOption)),
  recommendation: DecisionRecommendation,
  blocks: Schema.optionalKey(Schema.Array(QuestionBlock)),
  /** The asker's own kind for the decision, shown when no PM classified it. */
  kind: Schema.optionalKey(PmQuestionKind),
  /** The option a full-auto Team settles on at once. */
  auto: Schema.optionalKey(DecisionOptionId),
  /** The option a full-auto Team settles on at once while nobody attends the Run. */
  unattendedAuto: Schema.optionalKey(DecisionOptionId),
  unanswered: Schema.optionalKey(UnansweredRule),
  /** The Tasks the asker names as held until it is settled. */
  holds: Schema.optionalKey(Schema.Array(Id).check(Schema.isUnique())),
  /** The drafted-answer schema of a code ask. */
  drafts: Schema.optionalKey(Schema.Struct({ schema: AnswerSchemaJson })),
  /** The Agent a code ask's replies run. */
  replyAgent: Schema.optionalKey(ShortText)
}

/** Every check of a decision that needs nothing but the decision, named by the rule it breaks. */
export const DecisionRules = [
  'decision_shape',
  'decision_no_answer',
  'decision_option_ids_not_unique',
  'decision_answer_schema_invalid',
  'decision_drafts_schema_invalid',
  'decision_recommendation_not_offered',
  'decision_auto_not_offered',
  'decision_auto_on_human_only',
  'decision_unanswered_not_offered',
  'decision_unanswered_on_human_only',
  'decision_unanswered_on_kind',
  'decision_unanswered_not_future',
  'decision_too_many_options',
  'decision_too_many_blocks',
  'decision_too_many_table_rows',
  'decision_too_many_chart_series',
  'decision_too_many_chart_points',
  'decision_run_file_outside_run',
  'decision_artifact_not_html',
  'decision_change_request_outside_workspace',
  'decision_task_hidden'
] as const

export type DecisionRule = (typeof DecisionRules)[number]

/** Why Kitman refuses to open a decision: the rule it breaks, and the problem in words for its asker. */
export type DecisionRefusal = { readonly rule: DecisionRule; readonly problem: string }

type DecisionFields = Schema.Struct.Type<typeof decisionBodyFields> & { readonly answerSchema?: AnswerSchemaJson }

const refused = (rule: DecisionRule, problem: string): DecisionRefusal => ({ rule, problem })

/** The rule a decision breaks on its own: it takes an answer, and each option id it names is one of its options. */
export const decisionConsistencyRefusal = (decision: DecisionFields): DecisionRefusal | undefined => {
  const ids = (decision.options ?? []).map(option => option.id)
  const offered = ids.length === 0 ? 'it has no options' : `its options are ${ids.join(', ')}`

  if (decision.options === undefined && decision.answerSchema === undefined)
    return refused('decision_no_answer', 'A decision has options, an answer schema, or both')

  if (new Set(ids).size !== ids.length)
    return refused('decision_option_ids_not_unique', `Each option id is unique within its decision: ${ids.join(', ')}`)

  const read = decision.answerSchema === undefined ? undefined : decodeAnswerSchema(decision.answerSchema)

  if (read !== undefined && 'problem' in read) return refused('decision_answer_schema_invalid', read.problem)

  const ambiguous = read === undefined ? undefined : ids.find(id => answerProblem(read.schema, id) === undefined)

  if (ambiguous !== undefined)
    return refused('decision_answer_schema_invalid', `The answer schema also accepts the option id "${ambiguous}"`)

  if (decision.drafts !== undefined) {
    const drafts = decodeAnswerSchema(decision.drafts.schema)

    if ('problem' in drafts)
      return refused('decision_drafts_schema_invalid', `The drafted-answer schema: ${drafts.problem}`)
  }

  const recommendation = decision.recommendation

  if ('option' in recommendation && !ids.includes(recommendation.option))
    return refused(
      'decision_recommendation_not_offered',
      `The recommended option "${recommendation.option}" is not one of the decision's options: ${offered}`
    )

  if ('value' in recommendation) {
    const problem =
      read === undefined
        ? 'it has no answer schema to decode it'
        : answerProblem(read.schema, encodeJsonStringSync(recommendation.value))

    if (problem !== undefined)
      return refused('decision_recommendation_not_offered', `The recommended value is refused: ${problem}`)
  }

  if ('informationOnly' in recommendation && decision.options !== undefined)
    return refused(
      'decision_recommendation_not_offered',
      'A decision with options always has one to recommend: recommend an option instead of informationOnly'
    )

  for (const [field, id] of [
    ['auto', decision.auto],
    ['unattendedAuto', decision.unattendedAuto]
  ] as const)
    if (id !== undefined && !ids.includes(id))
      return refused('decision_auto_not_offered', `${field} "${id}" is not one of the decision's options: ${offered}`)

  if (
    decision.unanswered !== undefined &&
    'applies' in decision.unanswered &&
    !ids.includes(decision.unanswered.applies)
  )
    return refused(
      'decision_unanswered_not_offered',
      `unanswered applies "${decision.unanswered.applies}", which is not one of the decision's options: ${offered}`
    )

  return undefined
}

const consistent = Schema.makeFilter(
  (decision: DecisionFields) => decisionConsistencyRefusal(decision)?.problem ?? true
)

/** A decision as a Question carries it to its readers; its answer schema is the Question's `answerSchema`. */
export const DecisionBody = Schema.Struct({
  ...decisionBodyFields,
  options: Schema.optionalKey(
    Schema.Array(Schema.Struct({ ...DecisionOption.fields, drafted: Schema.optionalKey(DraftedOption.fields.drafted) }))
  )
})

export type DecisionBody = (typeof DecisionBody)['Type']

/** A decision as its asker declares it: each option id it names is one of its options. */
export const DecisionDeclaration = Schema.Struct({
  ...decisionBodyFields,
  /** The schema a structured answer decodes against. */
  answerSchema: Schema.optionalKey(AnswerSchemaJson)
}).check(consistent)

export type DecisionDeclaration = (typeof DecisionDeclaration)['Type']

const positive = (most: number) => Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(most))

/** How much one decision may hold, a Workspace setting. */
export const DecisionLimits = Schema.Struct({
  optionsPerQuestion: positive(100),
  blocksPerBody: positive(100),
  tableRows: positive(1000),
  chartSeries: positive(100),
  pointsPerSeries: positive(1000),
  /** The artifact block's frame height, in CSS pixels. */
  artifactHeight: positive(4000)
})

export type DecisionLimits = (typeof DecisionLimits)['Type']

export const DecisionLimitNames = [
  'optionsPerQuestion',
  'blocksPerBody',
  'tableRows',
  'chartSeries',
  'pointsPerSeries',
  'artifactHeight'
] as const satisfies readonly (keyof DecisionLimits)[]

/** A change to some of a Workspace's decision limits; the rest stay as they are. */
export const DecisionLimitsUpdate = DecisionLimits.mapFields(fields => ({
  optionsPerQuestion: Schema.optionalKey(fields.optionsPerQuestion),
  blocksPerBody: Schema.optionalKey(fields.blocksPerBody),
  tableRows: Schema.optionalKey(fields.tableRows),
  chartSeries: Schema.optionalKey(fields.chartSeries),
  pointsPerSeries: Schema.optionalKey(fields.pointsPerSeries),
  artifactHeight: Schema.optionalKey(fields.artifactHeight)
}))

export type DecisionLimitsUpdate = (typeof DecisionLimitsUpdate)['Type']

export const defaultDecisionLimits: DecisionLimits = {
  optionsPerQuestion: 9,
  blocksPerBody: 12,
  tableRows: 50,
  chartSeries: 6,
  pointsPerSeries: 60,
  artifactHeight: 480
}

/** Every block a decision shows: its body's and its options' previews. */
export const decisionBlocks = (decision: Pick<DecisionBody, 'blocks' | 'options'>): readonly QuestionBlock[] => [
  ...(decision.blocks ?? []),
  ...(decision.options ?? []).flatMap(option => (option.preview === undefined ? [] : [option.preview]))
]

const optionLimitRefusal = (options: number, limits: DecisionLimits): DecisionRefusal | undefined =>
  options > limits.optionsPerQuestion
    ? refused(
        'decision_too_many_options',
        `A decision has at most ${limits.optionsPerQuestion} options in this Workspace, and this one has ${options}`
      )
    : undefined

const limitRefusal = (decision: DecisionDeclaration, limits: DecisionLimits): DecisionRefusal | undefined => {
  const tooManyOptions = optionLimitRefusal(decision.options?.length ?? 0, limits)

  if (tooManyOptions !== undefined) return tooManyOptions

  const blocks = decision.blocks?.length ?? 0

  if (blocks > limits.blocksPerBody)
    return refused(
      'decision_too_many_blocks',
      `A decision's body has at most ${limits.blocksPerBody} blocks in this Workspace, and this one has ${blocks}`
    )

  return blockLimitRefusal(decisionBlocks(decision), limits)
}

const blockLimitRefusal = (blocks: readonly QuestionBlock[], limits: DecisionLimits): DecisionRefusal | undefined => {
  for (const block of blocks) {
    if (block.kind === 'table' && block.rows.length > limits.tableRows)
      return refused(
        'decision_too_many_table_rows',
        `A table has at most ${limits.tableRows} rows in this Workspace, and one has ${block.rows.length}`
      )

    if (block.kind !== 'chart') continue

    if (block.series.length > limits.chartSeries)
      return refused(
        'decision_too_many_chart_series',
        `A chart has at most ${limits.chartSeries} series in this Workspace, and one has ${block.series.length}`
      )

    const longest = block.series.find(series => series.points.length > limits.pointsPerSeries)

    if (longest !== undefined)
      return refused(
        'decision_too_many_chart_points',
        `A chart series has at most ${limits.pointsPerSeries} points in this Workspace, and "${longest.name}" has ${longest.points.length}`
      )
  }

  return undefined
}

/** Why a Workspace's limits refuse a drafted option, which makes `options` options in all; undefined when they allow it. */
export const draftLimitRefusal = (
  draft: OptionDraft,
  options: number,
  limits: DecisionLimits
): DecisionRefusal | undefined =>
  optionLimitRefusal(options, limits) ?? blockLimitRefusal(draft.preview === undefined ? [] : [draft.preview], limits)

/** What a decision is checked against beyond itself when it opens. */
export type DecisionContext = {
  readonly limits: DecisionLimits
  /** When it opens: an `unanswered` rule applies later than this. */
  readonly now: Date
  /** Only a person may answer it, so no full auto or unanswered rule settles it. */
  readonly humanOnly: boolean
  /** The kind the PM that asked it classified it as, if a PM did. */
  readonly pmKind?: PmQuestionKind
}

const contextRefusal = (decision: DecisionDeclaration, context: DecisionContext): DecisionRefusal | undefined => {
  if (context.humanOnly && (decision.auto !== undefined || decision.unattendedAuto !== undefined))
    return refused(
      'decision_auto_on_human_only',
      'Only a person answers a human-only decision, so it declares neither auto nor unattendedAuto'
    )

  const unanswered = decision.unanswered

  if (unanswered === undefined || !('applies' in unanswered)) return undefined

  if (context.humanOnly)
    return refused(
      'decision_unanswered_on_human_only',
      'Only a person answers a human-only decision, so its unanswered rule waits rather than applies an option'
    )

  const personSettled = [decision.kind, context.pmKind].find(
    kind => kind !== undefined && kindsAPersonSettles.includes(kind)
  )

  if (personSettled !== undefined)
    return refused(
      'decision_unanswered_on_kind',
      `A decision of kind ${personSettled} waits for a person, so its unanswered rule cannot apply an option`
    )

  // A leap second is a valid Timestamp that parses to NaN.
  if (!(Date.parse(unanswered.on) > context.now.getTime()))
    return refused(
      'decision_unanswered_not_future',
      `unanswered applies its option on ${unanswered.on}, which is not in the future`
    )

  return undefined
}

const decodeDecisionFields = Schema.decodeUnknownResult(
  Schema.Struct({ ...decisionBodyFields, answerSchema: Schema.optionalKey(AnswerSchemaJson) })
)

/** Reads a declared decision, or the first rule it breaks that needs nothing but the decision: its shape, or its own option ids. */
export const readDecisionDeclaration = (
  declared: DecisionDeclaration
): { readonly decision: DecisionDeclaration } | DecisionRefusal => {
  const decoded = decodeDecisionFields(declared)

  if (decoded._tag === 'Failure')
    return refused('decision_shape', `The decision is not one Kitman reads: ${String(decoded.failure)}`)

  return decisionConsistencyRefusal(decoded.success) ?? { decision: decoded.success }
}

/**
 * Reads a declared decision, or the first rule it breaks: its shape, its own option ids, the Workspace's limits, and
 * what a human-only Question or its kind allows. The rules that read other records, Run Files, ChangeRequests and
 * Tasks, are the store's.
 */
export const readDecision = (
  declared: DecisionDeclaration,
  context: DecisionContext
): { readonly decision: DecisionDeclaration } | DecisionRefusal => {
  const read = readDecisionDeclaration(declared)

  if ('rule' in read) return read

  return limitRefusal(read.decision, context.limits) ?? contextRefusal(read.decision, context) ?? read
}

/** The Run Files a decision names, and whether each must be an HTML artifact. */
export const decisionRunFiles = (decision: Pick<DecisionBody, 'blocks' | 'options'>) =>
  decisionBlocks(decision).flatMap(block => {
    switch (block.kind) {
      case 'image':
        return [{ runFileId: block.runFileId, html: false }]
      case 'artifact':
        return [{ runFileId: block.runFileId, html: true }]
      case 'before-after':
        return block.pairs.flatMap(pair =>
          [pair.before, pair.after].flatMap(id => (id === undefined ? [] : [{ runFileId: id, html: false }]))
        )
      default:
        return []
    }
  })

/** The ChangeRequests a decision's diff blocks show. */
export const decisionChangeRequests = (decision: Pick<DecisionBody, 'blocks' | 'options'>) => [
  ...new Set(decisionBlocks(decision).flatMap(block => (block.kind === 'diff' ? [block.changeRequestId] : [])))
]

/** Why an answer does not settle a decision, naming what it accepts; undefined when it does. */
export const decisionAnswerProblem = (
  decision: { readonly optionIds: readonly string[]; readonly answerSchema?: AnswerSchema },
  answer: string
): string | undefined => {
  const { optionIds, answerSchema } = decision

  if (optionIds.includes(answer)) return undefined

  const structured = answerSchema === undefined ? undefined : answerProblem(answerSchema, answer)

  if (answerSchema !== undefined && structured === undefined) return undefined

  const byId = optionIds.length === 0 ? undefined : `one of the option ids ${optionIds.join(', ')}`
  const byValue = answerSchema === undefined ? undefined : 'a structured answer its answer schema decodes'

  return `This decision is answered with ${[byId, byValue].filter(each => each !== undefined).join(', or ')}${
    structured === undefined ? '' : `: ${structured}`
  }`
}
