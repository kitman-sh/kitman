import { isString } from './runtime-type'

/** An answer to choose from, with the trade-off beside it. */
export type QuestionOption = string | { readonly value: string; readonly description?: string }

export const optionValue = (option: QuestionOption) => (isString(option) ? option : option.value)

/** The option values, and each option's description by value; none when no option has one. */
export const splitQuestionOptions = (options: readonly QuestionOption[]) => {
  const descriptions = Object.fromEntries(
    options.flatMap(option =>
      isString(option) || option.description === undefined || option.description.trim() === ''
        ? []
        : [[option.value, option.description]]
    )
  )

  return {
    options: options.map(optionValue),
    ...(Object.keys(descriptions).length === 0 ? undefined : { optionDescriptions: descriptions })
  }
}

/** A Question's recommendation as its asker gives it; `Question` in loop.ts says what each field means. */
export type QuestionRecommendation = {
  readonly options?: readonly QuestionOption[]
  readonly recommended?: string
  readonly recommendationReason?: string
  readonly informationOnly?: boolean
}

/** Why a Question cannot be put as it is, written for the agent or author who asked it; undefined when it can. */
export const recommendationProblem = (question: QuestionRecommendation): string | undefined => {
  const options = question.options?.map(optionValue)
  const reason = question.recommendationReason?.trim() ?? ''
  const recommended = question.recommended?.trim() ?? ''

  if (question.informationOnly === true) {
    if (options !== undefined)
      return 'A Question with options always has one to recommend: set `recommended` to one of them, and drop `informationOnly`.'

    if (recommended !== '')
      return 'A Question that recommends an answer is not `informationOnly`: drop `informationOnly`.'

    return reason === ''
      ? 'Say in `recommendationReason` why you cannot suggest an answer, such as that only the person knows the secret’s name.'
      : undefined
  }

  if (recommended === '')
    return `Add \`recommended\`: the answer you would pick${options === undefined ? ', as a suggested free-text answer' : `, one of: ${options.join(', ')}`}. Add \`recommendationReason\` too, in one or two sentences. Only a Question that purely asks for information you cannot guess, such as a secret's name, may set \`informationOnly\` instead and say why in \`recommendationReason\`.`

  if (options !== undefined && !options.includes(question.recommended ?? ''))
    return `The recommended answer "${question.recommended}" is not one of the options: ${options.join(', ')}.`

  return reason === ''
    ? 'Add `recommendationReason`: why you recommend that answer, in one or two sentences.'
    : undefined
}

/** What a Question carries beside its prompt and options to help a person answer. */
export type QuestionAdvice = Omit<QuestionRecommendation, 'options'> & {
  readonly optionDescriptions?: Readonly<Record<string, string>>
}

/** The advice fields that are set, so they can be spread into a record that leaves unset keys out. */
export const questionAdvice = (question: {
  readonly [Field in keyof QuestionAdvice]?: QuestionAdvice[Field] | undefined
}): QuestionAdvice => ({
  ...(question.optionDescriptions === undefined ? undefined : { optionDescriptions: question.optionDescriptions }),
  ...(question.recommended === undefined ? undefined : { recommended: question.recommended }),
  ...(question.recommendationReason === undefined
    ? undefined
    : { recommendationReason: question.recommendationReason }),
  ...(question.informationOnly === true ? { informationOnly: true } : undefined)
})
