import type { Question } from '@kitman/core'
import { answerAccepts } from '@kitman/core/question-answer'
import { questionChoices, type OfferedQuestion, type QuestionChoice } from '@kitman/core/question-choices'

type Asked = OfferedQuestion &
  Pick<Question, 'stepKey' | 'prompt' | 'split' | 'humanOnly' | 'refusedOperation' | 'draftedOptions'>

const indent = (text: string, by: string) =>
  text
    .split('\n')
    .map(line => (line === '' ? '' : `${by}${line}`))
    .join('\n')

const terminalControl = /[\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]/gu

const visible = (control: string) => `\\u{${control.codePointAt(0)?.toString(16)}}`

/** Every line of a value indented, its other controls shown as escapes, so none can move to or pass for a label. */
export const valueLines = (value: string, by: string) =>
  value.split(/\r\n|\r|\n/).map(line => `${by}${line.replaceAll(terminalControl, visible)}`)

/** A value on one line, every control shown as an escape. */
export const inlineValue = (value: string) => value.replaceAll(terminalControl, visible)

const splitLines = (split: NonNullable<Asked['split']>) => [
  '  Split would move these acceptance criteria to new Tasks',
  ...split.entries.flatMap((entry, index) => [
    `  New Task ${index + 1} of ${split.entries.length}`,
    '    Title:',
    ...valueLines(entry.title, '        '),
    '    Promise:',
    ...valueLines(entry.promise, '        '),
    ...entry.criteria.flatMap((criterion, at) => [
      `    Criterion ${at + 1} of ${entry.criteria.length}:`,
      ...valueLines(criterion, '        ')
    ])
  ])
]

const orDrafted = (question: Asked) => (question.draftedOptions ?? []).map(({ id }) => ` or ${id}`).join('')

/** What Enter answers: the recommendation, when the Question would accept it. */
const enterChoice = (question: Asked): QuestionChoice | undefined => {
  const { recommended, suggestion } = questionChoices(question)

  return recommended ?? (suggestion === undefined ? undefined : { answer: suggestion, label: suggestion })
}

/** An option's label, with the id `kitman run answer` takes when that is not the label. */
const optionWords = ({ answer, label }: QuestionChoice) => (answer === label ? label : `${label}  [${answer}]`)

/** A Question as the terminal shows it: the prompt, then numbered options with the recommendation marked. */
export const questionLines = (question: Asked): readonly string[] => {
  const { options, takesOther, recommended, suggestion, reason, informationOnly } = questionChoices(question)

  return [
    `Question ${question.stepKey}:`,
    indent(question.prompt, '  '),
    ...(question.split === undefined ? [] : splitLines(question.split)),
    ...(question.humanOnly !== true
      ? []
      : question.refusedOperation === undefined
        ? ['  Only a person may answer this.']
        : [`  Only a person may answer this: Kitman refused the agent ${inlineValue(question.refusedOperation)}.`]),
    ...options.flatMap((option, index) => {
      const { description } = option
      const isRecommended = option === recommended

      return [
        `  ${index + 1}) ${optionWords(option)}${isRecommended ? '  (recommended)' : ''}`,
        ...(description === undefined ? [] : [indent(description, '     ')]),
        ...(isRecommended && reason !== undefined ? [indent(`Why: ${reason}`, '     ')] : [])
      ]
    }),
    ...(question.draftedOptions ?? []).flatMap(({ id, label, consequence }) => [
      `  ${id}) ${inlineValue(label)}  (drafted in reply)`,
      ...valueLines(consequence, '     ')
    ]),
    ...(suggestion !== undefined
      ? [`  Recommended: ${suggestion}`, ...(reason === undefined ? [] : [indent(`Why: ${reason}`, '     ')])]
      : []),
    ...(informationOnly && reason !== undefined ? [`  No recommendation: ${reason}`] : []),
    ...(options.length > 0 && takesOther && question.answerSchema === undefined
      ? ['  Or answer in your own words.']
      : []),
    ...(question.answerSchema === undefined
      ? []
      : [
          indent(
            `${options.length > 0 && takesOther ? 'Or answer' : 'Answer'} in JSON: ${answerAccepts(question.answerSchema)}`,
            '  '
          )
        ])
  ]
}

/** The prompt line that reads an answer, naming what Enter takes. */
export const answerPrompt = (question: Asked) => {
  const count = questionChoices(question).options.length
  const recommended = enterChoice(question)?.label

  const choices =
    count > 0
      ? `Answer 1${count === 1 ? '' : `-${count}`}`
      : question.answerSchema === undefined
        ? 'Your answer'
        : 'Your answer, in JSON'

  return `${choices}${orDrafted(question)}${recommended === undefined ? '' : `, Enter for ${recommended}`}: `
}

export type Reply = { readonly answer: string } | { readonly retry: string }

/** What a typed reply answers: a number picks that option, Enter the recommendation, words a free-text answer. */
export const readReply = (question: Asked, typed: string): Reply => {
  const reply = typed.trim()
  const { options, takesOther } = questionChoices(question)

  if (reply === '') {
    const recommended = enterChoice(question)

    if (recommended !== undefined) return { answer: recommended.answer }

    return { retry: options.length > 0 ? `Pick 1-${options.length}${orDrafted(question)}.` : 'Type an answer.' }
  }

  if (/^\d+$/.test(reply) && options.length > 0) {
    const picked = options[Number(reply) - 1]

    if (picked !== undefined) return { answer: picked.answer }
  }

  const drafted = (question.draftedOptions ?? []).map(({ id }) => ({ answer: id, label: id }))
  const choices = [...options, ...drafted]
  const exact = choices.find(option => option.answer === reply)

  if (exact !== undefined) return { answer: exact.answer }

  const [named, ...alsoNamed] = choices.filter(option =>
    [option.label, option.answer].some(name => name.toLowerCase() === reply.toLowerCase())
  )

  if (named !== undefined && alsoNamed.length === 0) return { answer: named.answer }

  if (takesOther) return { answer: reply }

  return {
    retry: `Pick 1-${options.length}${orDrafted(question)}${enterChoice(question) === undefined ? '' : ', or press Enter'}.`
  }
}
