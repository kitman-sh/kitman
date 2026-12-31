import {
  type DecisionInboxClosedRow,
  type DecisionInboxClosedFilter,
  DecisionInboxClosedFilters,
  type DecisionInboxDecision,
  type DecisionInboxInProgressRow,
  type DecisionInboxPrecedent,
  type DecisionInboxRow,
  type DecisionOption,
  decisionRunFiles,
  type ProposalDecisionRecommendation,
  type Question,
  type QuestionBlock,
  type DecisionRecommendation,
  type AnswerSchemaJson,
  answerAccepts,
  answerProblem,
  decodeAnswerSchema
} from '@kitman/core'
import * as Match from 'effect/Match'
import { encodeJsonStringSync } from '@kitman/core/json'
import { inlineValue, valueLines } from './question-prompt'

const indent = (text: string, by: string) =>
  text
    .split('\n')
    .map(line => (line === '' ? '' : `${by}${line}`))
    .join('\n')

/** Relative age from an ISO timestamp, matching the CLI's compact age phrasing. */
export const formatAge = (iso: string, nowMs: number): string => {
  const parsed = Date.parse(iso)

  if (Number.isNaN(parsed)) return iso

  const elapsedSeconds = Math.max(0, Math.floor((nowMs - parsed) / 1000))

  if (elapsedSeconds < 60) return 'just now'

  if (elapsedSeconds < 60 * 60) return `${Math.floor(elapsedSeconds / 60)}m ago`

  if (elapsedSeconds < 24 * 60 * 60) return `${Math.floor(elapsedSeconds / (60 * 60))}h ago`

  return `${Math.floor(elapsedSeconds / (24 * 60 * 60))}d ago`
}

export const isDecisionInboxClosedFilter = (value: string): value is DecisionInboxClosedFilter =>
  DecisionInboxClosedFilters.some(known => known === value)

export const decisionInboxNeedsYouLines = (items: readonly DecisionInboxRow[], nowMs: number): readonly string[] => {
  if (items.length === 0) return ['You’re all caught up.']

  return items.flatMap(row => {
    const held = `${row.heldCount} Task${row.heldCount === 1 ? '' : 's'} held`
    const kind = row.kind ?? row.ref

    const parts = [
      `${row.ref}:${row.id}`,
      inlineValue(row.title),
      `[${kind}]`,
      ...(row.mission === undefined ? [] : [`Mission: ${inlineValue(row.mission.name)}`]),
      held,
      formatAge(row.askedAt, nowMs)
    ]

    const ask = row.ask.trim()
    const showAsk = ask.length > 0 && ask !== row.title.trim()

    return [parts.join('  '), ...(showAsk ? [`  ${inlineValue(ask)}`] : [])]
  })
}

export const decisionInboxInProgressLines = (items: readonly DecisionInboxInProgressRow[]): readonly string[] => {
  if (items.length === 0) return ['Nothing in progress.']

  return items.map(row => {
    const actions = row.actions.map(action => action.kind).join(', ')

    return [
      row.runId,
      inlineValue(row.loop.title),
      row.status.word,
      ...(row.task === undefined ? [] : [row.task.key]),
      ...(row.mission === undefined ? [] : [`Mission: ${inlineValue(row.mission.name)}`]),
      ...(row.currentStep === undefined ? [] : [`Step: ${inlineValue(row.currentStep)}`]),
      ...(actions.length === 0 ? [] : [`[${actions}]`])
    ].join('  ')
  })
}

const precedentLabel = (precedent: DecisionInboxPrecedent): string => {
  if ('decision' in precedent) return `precedent: ${inlineValue(precedent.title ?? precedent.decision)}`

  if ('tasteMemory' in precedent) return `taste memory: ${inlineValue(precedent.content ?? precedent.tasteMemory)}`

  if ('guide' in precedent) {
    const repo = precedent.guide.repoName ?? precedent.guide.repoBindingId

    return `guide: ${inlineValue(`${repo}/${precedent.guide.path}#${precedent.guide.section}`)}`
  }

  const mission = precedent.mission.missionName ?? precedent.mission.missionId

  return `mission: ${inlineValue(`${mission} (${precedent.mission.part})`)}`
}

export const decisionInboxClosedLines = (
  items: readonly DecisionInboxClosedRow[],
  nowMs: number
): readonly string[] => {
  if (items.length === 0) return ['No closed decisions.']

  return items.flatMap(row => {
    const chosen =
      row.chosenBy === undefined
        ? undefined
        : 'pm' in row.chosenBy
          ? `by PM (${row.chosenBy.pm.level})`
          : 'person' in row.chosenBy
            ? `by person ${row.chosenBy.person}`
            : 'auto' in row.chosenBy
              ? 'automatically'
              : 'when unanswered'

    const status = row.closedBecause !== undefined ? `${row.status} (${row.closedBecause})` : row.status

    const parts = [
      `${row.ref}:${row.id}`,
      inlineValue(row.title),
      `[${row.kind ?? row.ref}]`,
      status,
      ...(chosen === undefined ? [] : [chosen]),
      ...(row.mission === undefined ? [] : [`Mission: ${inlineValue(row.mission.name)}`]),
      formatAge(row.settledAt, nowMs),
      ...(row.overturnable && row.decisionId !== undefined ? [`(overturn: ${row.decisionId})`] : [])
    ]

    return [parts.join('  '), ...(row.precedent === undefined ? [] : [`  ${precedentLabel(row.precedent)}`])]
  })
}

export type ParsedDecisionTarget =
  | { readonly ref: 'question'; readonly id: string }
  | { readonly ref: 'proposal'; readonly id: string }
  | { readonly ref: 'decision'; readonly id: string }
  | { readonly ref: 'bare'; readonly id: string }

export const parseDecisionTarget = (raw: string): ParsedDecisionTarget | { readonly error: string } => {
  const separator = raw.indexOf(':')

  if (separator === -1) {
    return raw.trim() === '' ? { error: 'Decision id cannot be empty' } : { ref: 'bare', id: raw }
  }

  const prefix = raw.slice(0, separator)
  const id = raw.slice(separator + 1)

  if (id === '') return { error: `${raw} is missing an id after "${prefix}:"` }

  if (prefix === 'question' || prefix === 'proposal' || prefix === 'decision') return { ref: prefix, id }

  return { error: `${raw} is not a decision ref; use question:<id>, proposal:<id>, decision:<id>, or a bare id` }
}

export const collectDecisionRunFileIds = (
  blocks: readonly QuestionBlock[],
  options: readonly DecisionOption[]
): readonly string[] => {
  const fromBlocks = decisionRunFiles({ blocks, options }).map(file => file.runFileId)

  return [...new Set(fromBlocks)]
}

const runFileLinkOf = (runFileId: string, runId: string | undefined, links: ReadonlyMap<string, string>): string => {
  const issued = links.get(runFileId)

  if (issued !== undefined) return issued

  return runId === undefined ? `run-file:${runFileId}` : `kitman run file get ${runId} ${runFileId}`
}

export const decisionBlockLines = (
  block: QuestionBlock,
  runId: string | undefined,
  links: ReadonlyMap<string, string>,
  by = '  '
): readonly string[] => {
  switch (block.kind) {
    case 'image':
      return [`${by}Image: ${inlineValue(block.caption)}`, `${by}  ${runFileLinkOf(block.runFileId, runId, links)}`]
    case 'artifact':
      return [`${by}Artifact: ${inlineValue(block.title)}`, `${by}  ${runFileLinkOf(block.runFileId, runId, links)}`]
    case 'table': {
      const header = block.columns.map(inlineValue).join(' | ')
      const divider = block.columns.map(column => '-'.repeat(Math.max(3, Math.min(column.length, 20)))).join(' | ')

      return [`${by}${header}`, `${by}${divider}`, ...block.rows.map(row => `${by}${row.map(inlineValue).join(' | ')}`)]
    }

    case 'chart':
      return [
        `${by}Chart (${block.type}${block.unit === '' ? '' : `, ${inlineValue(block.unit)}`}):`,
        ...block.series.map(
          series =>
            `${by}  ${inlineValue(series.name)}: ${series.points.map(point => `${point.x}=${point.y}`).join(', ')}`
        )
      ]
    case 'before-after':
      return [
        `${by}Before / After:`,
        ...block.pairs.flatMap(pair => [
          `${by}  ${inlineValue(pair.target)} (${inlineValue(pair.variant)}):`,
          ...(pair.before === undefined ? [] : [`${by}    before: ${runFileLinkOf(pair.before, runId, links)}`]),
          ...(pair.after === undefined ? [] : [`${by}    after: ${runFileLinkOf(pair.after, runId, links)}`]),
          ...(pair.note === undefined ? [] : valueLines(pair.note, `${by}    `))
        ])
      ]
    case 'diff':
      return [
        `${by}Diff: ChangeRequest ${block.changeRequestId}`,
        ...(block.paths === undefined ? [] : block.paths.map(path => `${by}  ${inlineValue(path)}`))
      ]
  }
}

export type DecisionViewData = {
  readonly prompt: string
  readonly runId?: string
  readonly options: readonly DecisionOption[]
  readonly recommendation?: DecisionRecommendation | ProposalDecisionRecommendation
  readonly answerSchema?: AnswerSchemaJson
  readonly blocks: readonly QuestionBlock[]
  readonly humanOnly?: boolean
  readonly refusedOperation?: string
}

export const decisionViewOf = (detail: DecisionInboxDecision): DecisionViewData => {
  if (detail.ref === 'proposal') {
    return {
      prompt: detail.proposal.question,
      options: detail.proposal.options,
      recommendation: detail.proposal.recommendation,
      answerSchema: detail.proposal.answerSchema,
      blocks: detail.proposal.blocks
    }
  }

  const { question } = detail
  const declaredOptions: readonly DecisionOption[] = question.decision?.options ?? []

  // Legacy Questions (if ever returned by an older server) have string options with no separate ids.
  const options: readonly DecisionOption[] =
    question.decision !== undefined
      ? declaredOptions
      : [
          ...(question.options ?? []).map(option => ({
            id: option,
            label: option,
            consequence: question.optionDescriptions?.[option] ?? ''
          })),
          ...(question.draftedOptions ?? []).map(option => ({
            id: option.id,
            label: option.label,
            consequence: option.consequence,
            ...(option.preview === undefined ? undefined : { preview: option.preview })
          }))
        ]

  return {
    prompt: question.prompt,
    runId: question.runId,
    options,
    ...(question.decision !== undefined ? { recommendation: question.decision.recommendation } : undefined),
    ...(question.answerSchema === undefined ? undefined : { answerSchema: question.answerSchema }),
    blocks: question.decision?.blocks ?? [],
    ...(question.humanOnly === true ? { humanOnly: true } : undefined),
    ...(question.refusedOperation === undefined ? undefined : { refusedOperation: question.refusedOperation })
  }
}

const recommendedOptionId = (
  recommendation: DecisionRecommendation | ProposalDecisionRecommendation | undefined
): string | undefined =>
  recommendation !== undefined && 'option' in recommendation ? recommendation.option : undefined

export const decisionOptionLines = (view: DecisionViewData, links: ReadonlyMap<string, string>): readonly string[] => {
  const recommendedId = recommendedOptionId(view.recommendation)
  const lines: string[] = []

  for (const option of view.options) {
    const isRecommended = option.id === recommendedId

    lines.push(`  [${option.id}] ${inlineValue(option.label)}${isRecommended ? '  (recommended)' : ''}`)

    if (option.consequence.trim().length > 0) lines.push(indent(option.consequence, '    '))

    if (isRecommended && view.recommendation !== undefined && view.recommendation.why.trim().length > 0) {
      lines.push(indent(`Why: ${view.recommendation.why}`, '    '))
    }

    if (option.preview !== undefined) lines.push(...decisionBlockLines(option.preview, view.runId, links, '    '))
  }

  if (view.recommendation !== undefined && 'value' in view.recommendation) {
    lines.push(`  Recommended: ${encodeJsonStringSync(view.recommendation.value)}`)

    if (view.recommendation.why.trim().length > 0) lines.push(indent(`Why: ${view.recommendation.why}`, '    '))
  } else if (view.recommendation !== undefined && 'informationOnly' in view.recommendation) {
    if (view.recommendation.why.trim().length > 0) {
      lines.push(indent(`No recommendation: ${view.recommendation.why}`, '  '))
    }
  }

  if (view.answerSchema !== undefined) {
    lines.push(
      indent(
        `${view.options.length > 0 ? 'Or answer' : 'Answer'} with --answer <json>: ${answerAccepts(view.answerSchema)}`,
        '  '
      )
    )
  }

  return lines
}

export const decisionDetailLines = (
  detail: DecisionInboxDecision,
  links: ReadonlyMap<string, string>
): readonly string[] => {
  const view = decisionViewOf(detail)
  const kind = detail.kind ?? detail.ref

  const header = [
    `${detail.ref}:${detail.id}`,
    inlineValue(detail.title),
    `[${kind}]`,
    ...(detail.mission === undefined ? [] : [`Mission: ${inlineValue(detail.mission.name)}`]),
    `${detail.heldCount} Task${detail.heldCount === 1 ? '' : 's'} held`
  ].join('  ')

  const lines: string[] = [header, indent(view.prompt, '  ')]

  if (view.humanOnly === true) {
    lines.push(
      view.refusedOperation === undefined
        ? '  Only a person may answer this.'
        : `  Only a person may answer this: Kitman refused the agent ${inlineValue(view.refusedOperation)}.`
    )
  }

  for (const block of view.blocks) lines.push(...decisionBlockLines(block, view.runId, links, '  '))

  lines.push(...decisionOptionLines(view, links))

  if (detail.heldTasks.length > 0) {
    lines.push('  Held Tasks:')

    for (const task of detail.heldTasks) {
      lines.push(`    ${task.key}  ${inlineValue(task.title)}  (${task.status.word})`)
    }
  }

  if (detail.handedOn !== undefined && detail.handedOn.length > 0) {
    lines.push('  Handed on:')

    for (const handOn of detail.handedOn) {
      lines.push(`    ${handOn.level} (${handOn.kind}): ${inlineValue(handOn.reason)}`)
    }
  }

  if (detail.messages.items.length > 0) {
    lines.push('  Messages:')

    for (const message of detail.messages.items) {
      const who = Match.value(message.author).pipe(
        Match.when({ kind: 'person' }, author => `person ${author.userId}`),
        Match.when({ kind: 'asker' }, () => 'asker'),
        Match.when({ kind: 'actor' }, author => author.actorType),
        Match.exhaustive
      )

      lines.push(`    ${who}: ${inlineValue(message.words)}`)
    }
  }

  return lines
}

export const decisionQuestionLines = (
  question: Question,
  links: ReadonlyMap<string, string> = new Map()
): readonly string[] => {
  const view: DecisionViewData = {
    prompt: question.prompt,
    runId: question.runId,
    options: question.decision?.options ?? [],
    ...(question.decision !== undefined ? { recommendation: question.decision.recommendation } : undefined),
    ...(question.answerSchema === undefined ? undefined : { answerSchema: question.answerSchema }),
    blocks: question.decision?.blocks ?? [],
    ...(question.humanOnly === true ? { humanOnly: true } : undefined),
    ...(question.refusedOperation === undefined ? undefined : { refusedOperation: question.refusedOperation })
  }

  return [
    `Question ${question.id} (${question.stepKey}):`,
    indent(view.prompt, '  '),
    ...view.blocks.flatMap(block => decisionBlockLines(block, view.runId, links, '  ')),
    ...decisionOptionLines(view, links)
  ]
}

/** Validates an option selection strictly by option id, refusing labels and naming valid option ids. */
export const validateDecisionOptionId = (
  options: readonly DecisionOption[],
  answerSchema: AnswerSchemaJson | undefined,
  given: string
): string | undefined => {
  const ids = options.map(option => option.id)

  if (ids.includes(given)) return undefined

  const validList = ids.length === 0 ? 'none (use --answer <json>)' : ids.join(', ')
  const jsonHint = answerSchema !== undefined && ids.length > 0 ? ' Or use --answer <json>.' : ''

  if (ids.length === 0) {
    return `This decision has no options; answer it with --answer <json>.`
  }

  const normalized = given.trim().toLowerCase()
  const matchedLabel = options.find(option => option.label.trim().toLowerCase() === normalized)

  if (matchedLabel !== undefined) {
    return `"${given}" is a label, not an option id. Valid option ids: ${validList}.${jsonHint}`
  }

  return `"${given}" is not a valid option id. Valid option ids: ${validList}.${jsonHint}`
}

/** Validates a structured JSON answer against the decision's answer schema. */
export const validateStructuredDecisionAnswer = (
  options: readonly DecisionOption[],
  answerSchema: AnswerSchemaJson | undefined,
  rawJson: string
): string | undefined => {
  if (answerSchema === undefined) {
    const ids = options.map(option => option.id)

    return `This decision does not accept a structured --answer.${ids.length === 0 ? '' : ` Valid option ids: ${ids.join(', ')}.`}`
  }

  const decoded = decodeAnswerSchema(answerSchema)

  if ('problem' in decoded) return decoded.problem

  return answerProblem(decoded.schema, rawJson)
}

export const decisionTerminalPrompt = (view: Pick<DecisionViewData, 'options' | 'recommendation' | 'answerSchema'>) => {
  const ids = view.options.map(option => option.id)
  const recommendedId = recommendedOptionId(view.recommendation)

  const choices =
    ids.length > 0
      ? `Option id (${ids.join('|')}${view.answerSchema === undefined ? '' : ', or JSON'})`
      : 'Your answer, in JSON'

  return `${choices}${recommendedId === undefined ? '' : `, Enter for ${recommendedId}`}: `
}

/** Reads an interactive terminal answer strictly by option id (refusing labels) or structured JSON. */
export const readDecisionTerminalReply = (
  view: Pick<DecisionViewData, 'options' | 'recommendation' | 'answerSchema'>,
  typed: string
): { readonly answer: string } | { readonly retry: string } => {
  const reply = typed.trim()
  const recommendedId = recommendedOptionId(view.recommendation)

  if (reply === '') {
    if (recommendedId !== undefined) return { answer: recommendedId }

    const ids = view.options.map(option => option.id)

    return {
      retry: ids.length > 0 ? `Enter one of the option ids: ${ids.join(', ')}.` : 'Enter a structured JSON answer.'
    }
  }

  if (view.options.some(option => option.id === reply)) return { answer: reply }

  const matchedLabel = view.options.find(option => option.label.trim().toLowerCase() === reply.toLowerCase())

  if (matchedLabel !== undefined) {
    const ids = view.options.map(option => option.id)

    return {
      retry: `"${reply}" is a label, not an option id. Valid option ids: ${ids.join(', ')}.`
    }
  }

  if (view.answerSchema !== undefined) {
    const decoded = decodeAnswerSchema(view.answerSchema)

    if (!('problem' in decoded) && answerProblem(decoded.schema, reply) === undefined) return { answer: reply }
  }

  const ids = view.options.map(option => option.id)
  const jsonHint = view.answerSchema === undefined ? '' : ' or a valid JSON answer'

  return {
    retry:
      ids.length > 0
        ? `"${reply}" is not a valid option id. Valid option ids: ${ids.join(', ')}${jsonHint}.`
        : 'Enter a valid JSON answer.'
  }
}
