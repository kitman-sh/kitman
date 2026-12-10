import type { Question } from '@kitman/core'
import { answerAccepts } from '@kitman/core/question-answer'

type Asked = Pick<
  Question,
  | 'stepKey'
  | 'prompt'
  | 'options'
  | 'freeText'
  | 'answerSchema'
  | 'optionDescriptions'
  | 'recommended'
  | 'recommendationReason'
  | 'informationOnly'
  | 'split'
  | 'humanOnly'
  | 'refusedOperation'
>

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

const takesWords = (question: Asked) => question.freeText === true || !question.options?.length

/** What Enter answers: the recommendation, when the Question would accept it. */
export const enterAnswer = (question: Asked) => {
  const { recommended, options } = question

  if (recommended === undefined) return undefined

  return options?.includes(recommended) === true || takesWords(question) ? recommended : undefined
}

/** A Question as the terminal shows it: the prompt, then numbered options with the recommendation marked. */
export const questionLines = (question: Asked): readonly string[] => {
  const options = question.options ?? []
  const recommended = enterAnswer(question)
  const reason = question.recommendationReason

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
      const description = question.optionDescriptions?.[option]
      const isRecommended = option === recommended

      return [
        `  ${index + 1}) ${option}${isRecommended ? '  (recommended)' : ''}`,
        ...(description === undefined ? [] : [indent(description, '     ')]),
        ...(isRecommended && reason !== undefined ? [indent(`Why: ${reason}`, '     ')] : [])
      ]
    }),
    ...(recommended !== undefined && !options.includes(recommended)
      ? [`  Recommended: ${recommended}`, ...(reason === undefined ? [] : [indent(`Why: ${reason}`, '     ')])]
      : []),
    ...(question.informationOnly === true && reason !== undefined ? [`  No recommendation: ${reason}`] : []),
    ...(options.length > 0 && question.freeText === true ? ['  Or answer in your own words.'] : []),
    ...(question.answerSchema === undefined
      ? []
      : [indent(`Answer in JSON: ${answerAccepts(question.answerSchema)}`, '  ')])
  ]
}

/** The prompt line that reads an answer, naming what Enter takes. */
export const answerPrompt = (question: Asked) => {
  const count = question.options?.length ?? 0
  const recommended = enterAnswer(question)

  const choices =
    count > 0
      ? `Answer 1${count === 1 ? '' : `-${count}`}`
      : question.answerSchema === undefined
        ? 'Your answer'
        : 'Your answer, in JSON'

  return `${choices}${recommended === undefined ? '' : `, Enter for ${recommended}`}: `
}

export type Reply = { readonly answer: string } | { readonly retry: string }

/** What a typed reply answers: a number picks that option, Enter the recommendation, words a free-text answer. */
export const readReply = (question: Asked, typed: string): Reply => {
  const reply = typed.trim()
  const options = question.options ?? []

  if (reply === '') {
    const recommended = enterAnswer(question)

    if (recommended !== undefined) return { answer: recommended }

    return { retry: options.length > 0 ? `Pick 1-${options.length}.` : 'Type an answer.' }
  }

  if (/^\d+$/.test(reply) && options.length > 0) {
    const picked = options[Number(reply) - 1]

    if (picked !== undefined) return { answer: picked }
  }

  const named = options.find(option => option.toLowerCase() === reply.toLowerCase())

  if (named !== undefined) return { answer: named }

  if (takesWords(question)) return { answer: reply }

  return { retry: `Pick 1-${options.length}${enterAnswer(question) === undefined ? '' : ', or press Enter'}.` }
}
