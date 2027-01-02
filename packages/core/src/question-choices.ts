import { encodeJsonStringSync } from './json'
import type { Question } from './loop'

/** An option as every surface offers it: the label shown, and the answer sent when it is picked. */
export type QuestionChoice = { readonly answer: string; readonly label: string; readonly description?: string }

/** What a Question offers whoever answers it, in either shape it was asked in. */
export type QuestionChoices = {
  readonly options: readonly QuestionChoice[]
  /** It takes an answer besides its options: words, or JSON its answer schema decodes. */
  readonly takesOther: boolean
  /** The option the asker recommends. */
  readonly recommended?: QuestionChoice
  /** The answer the asker recommends when it is none of the options. */
  readonly suggestion?: string
  /** Why it is recommended, or, when `informationOnly`, why nothing is. */
  readonly reason?: string
  readonly informationOnly: boolean
}

export type OfferedQuestion = Pick<
  Question,
  | 'options'
  | 'optionDescriptions'
  | 'freeText'
  | 'recommended'
  | 'recommendationReason'
  | 'informationOnly'
  | 'answerSchema'
  | 'decision'
>

const withRecommendation = (
  offered: Pick<QuestionChoices, 'options' | 'takesOther' | 'informationOnly'>,
  answer: string | undefined,
  reason: string | undefined
): QuestionChoices => {
  const recommended = offered.options.find(option => option.answer === answer)

  return {
    ...offered,
    ...(recommended === undefined ? undefined : { recommended }),
    ...(recommended === undefined && offered.takesOther && answer !== undefined ? { suggestion: answer } : undefined),
    ...(reason === undefined ? undefined : { reason })
  }
}

export const questionChoices = (question: OfferedQuestion): QuestionChoices => {
  const { decision } = question

  if (decision !== undefined) {
    const { recommendation } = decision

    return withRecommendation(
      {
        options: (decision.options ?? []).map(({ id, label, consequence }) => ({
          answer: id,
          label,
          description: consequence
        })),
        takesOther: question.answerSchema !== undefined,
        informationOnly: 'informationOnly' in recommendation
      },
      'option' in recommendation
        ? recommendation.option
        : 'value' in recommendation
          ? encodeJsonStringSync(recommendation.value)
          : undefined,
      recommendation.why
    )
  }

  const options = question.options ?? []

  return withRecommendation(
    {
      options: options.map(option => {
        const description = question.optionDescriptions?.[option]

        return { answer: option, label: option, ...(description === undefined ? undefined : { description }) }
      }),
      takesOther: options.length === 0 || question.freeText === true,
      informationOnly: question.informationOnly === true
    },
    question.recommended,
    question.recommendationReason
  )
}

/** An answer as a person reads it: the label of the option it picks, else the answer itself. */
export const answerLabel = (question: Pick<Question, 'decision'>, answer: string) =>
  question.decision?.options?.find(option => option.id === answer)?.label ?? answer
