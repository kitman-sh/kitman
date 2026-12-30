import { type DecisionDeclaration, OptionDraft, type QuestionBlock } from '@kitman/core/decision-question'
import * as Schema from 'effect/Schema'

/** Stored as the asker's reply when a reply Step fails, so the Question stays open and the person knows. */
export const fallbackReplyWords = 'I could not answer your reply. The question is still open.'

/** The typed output of a reply Step when the ask accepts no drafted options. */
export const ReplyOutput = Schema.Struct({
  words: Schema.String
})

/** The typed output of a reply Step when the ask declares `drafts`. */
export const ReplyOutputWithDraft = Schema.Struct({
  words: Schema.String,
  draft: Schema.optionalKey(OptionDraft)
})

/** One turn in the reply conversation passed to the replier agent. */
export type ReplyConversationEntry = {
  readonly by: 'person' | 'asker'
  readonly words: string
  readonly draft?: OptionDraft
}

/** Task metadata included in the replier prompt when the Run has a Task. */
export type ReplyTaskContext = {
  readonly id: string
  readonly key?: string | undefined
  readonly title?: string | undefined
  readonly type: { readonly id: string; readonly name: string }
  readonly outcome?: string | undefined
}

/** Renders a decision block into plain text for the replier agent prompt. */
export const renderBlockAsText = (block: QuestionBlock): string => {
  switch (block.kind) {
    case 'image':
      return `[Image: ${block.caption} (file ${block.runFileId})]`
    case 'table': {
      const header = `| ${block.columns.join(' | ')} |`
      const separator = `| ${block.columns.map(() => '---').join(' | ')} |`
      const rows = block.rows.map(row => `| ${row.join(' | ')} |`)

      return [header, separator, ...rows].join('\n')
    }

    case 'chart': {
      const series = block.series.map(
        entry => `- ${entry.name}: ${entry.points.map(point => `${point.x}=${point.y}`).join(', ')}`
      )

      return [`Chart (${block.type}${block.unit === '' ? '' : `, ${block.unit}`}):`, ...series].join('\n')
    }

    case 'before-after': {
      const pairs = block.pairs.map(
        pair =>
          `- ${pair.target} (${pair.variant}): before=${pair.before ?? 'none'}, after=${pair.after ?? 'none'}${
            pair.note === undefined ? '' : ` — ${pair.note}`
          }`
      )

      return ['Before/after:', ...pairs].join('\n')
    }

    case 'diff':
      return `Diff: ChangeRequest ${block.changeRequestId}${
        block.paths === undefined ? '' : ` (${block.paths.join(', ')})`
      }`
    case 'artifact':
      return `[Artifact: ${block.title} (file ${block.runFileId})]`
  }
}

const renderRecommendation = (decision: DecisionDeclaration) => {
  const { recommendation } = decision

  if ('option' in recommendation) return `Recommended option: ${recommendation.option} — ${recommendation.why}`

  if ('value' in recommendation)
    return `Recommended value: ${JSON.stringify(recommendation.value)} — ${recommendation.why}`

  return `Information only — ${recommendation.why}`
}

/** Builds the replier agent's prompt from the decision, its blocks as text, the conversation so far, and the Run's Task. */
export const formatReplyPrompt = ({
  prompt,
  decision,
  conversation,
  task
}: {
  readonly prompt: string
  readonly decision: DecisionDeclaration
  readonly conversation: readonly ReplyConversationEntry[]
  readonly task?: ReplyTaskContext | undefined
}) => {
  const sections: string[] = [`## Decision\n\n${prompt}`]

  if (task !== undefined) {
    const label = [task.key, task.title].filter(part => part !== undefined && part !== '').join(' — ')

    const lines = [
      `Task: ${label === '' ? task.id : `${label} (${task.id})`}`,
      `Type: ${task.type.name}`,
      ...(task.outcome === undefined ? [] : [`Outcome: ${task.outcome}`])
    ]

    sections.push(`## Task\n\n${lines.join('\n')}`)
  }

  if (decision.options !== undefined && decision.options.length > 0) {
    const options = decision.options.map(option => {
      const action = option.action === undefined ? '' : ` [action: ${option.action}]`

      const preview =
        option.preview === undefined
          ? ''
          : `\n  Preview:\n  ${renderBlockAsText(option.preview).replaceAll('\n', '\n  ')}`

      return `- \`${option.id}\` (${option.label})${action}: ${option.consequence}${preview}`
    })

    sections.push(`## Options\n\n${options.join('\n')}`)
  }

  sections.push(`## Recommendation\n\n${renderRecommendation(decision)}`)

  if (decision.answerSchema !== undefined)
    sections.push(`## Answer schema\n\n\`\`\`json\n${JSON.stringify(decision.answerSchema, null, 2)}\n\`\`\``)

  if (decision.blocks !== undefined && decision.blocks.length > 0)
    sections.push(`## Blocks\n\n${decision.blocks.map(renderBlockAsText).join('\n\n')}`)

  if (decision.drafts !== undefined)
    sections.push(
      `## Drafted options\n\nThis Question accepts drafted options. Draft one only when the person's reply asks for or implies an option not already offered, with its label and consequence (plus an optional preview block). The Question's drafts schema is:\n\n\`\`\`json\n${JSON.stringify(decision.drafts.schema, null, 2)}\n\`\`\``
    )
  else
    sections.push(
      `## Drafted options\n\nThis Question does not accept drafted options. Do not include a \`draft\` field in your output.`
    )

  if (conversation.length > 0) {
    const turns = conversation.map(entry => {
      const who = entry.by === 'person' ? 'Person' : 'Asker'

      const draft =
        entry.draft === undefined ? '' : `\n  [Drafted option: ${entry.draft.label} — ${entry.draft.consequence}]`

      return `${who}: ${entry.words}${draft}`
    })

    sections.push(`## Conversation so far\n\n${turns.join('\n\n')}`)
  }

  sections.push(
    "## Instructions\n\nAnswer the person's latest reply in plain words using only the decision, its blocks, the conversation, and the Task above. Compare options clearly when asked. Never answer the decision on the person's behalf."
  )

  return sections.join('\n\n')
}
