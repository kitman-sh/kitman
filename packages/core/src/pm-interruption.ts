import type { Question } from './loop'

export type PmInterruption = {
  /** The person who rates it once it is answered; undefined when nobody does. */
  readonly raterId?: string
  /** Their rating: whether it was theirs to decide. */
  readonly mine?: boolean
}

/** A Question a PM asked or handed on as an interruption of a person; undefined for any other Question. */
export const pmInterruptionOf = (
  question: Pick<Question, 'pm' | 'askedByPm' | 'answer' | 'responderPolicy'>
): PmInterruption | undefined => {
  const asked = question.pm ?? question.askedByPm

  if (asked === undefined) return undefined

  // One its agent asked names no addressee, so whoever answered it was the person interrupted.
  const raterId =
    question.pm === undefined ? question.answer?.answeredByUserId : question.responderPolicy.eligibleMemberIds[0]

  return {
    ...(raterId === undefined ? undefined : { raterId }),
    ...(asked.mine === undefined ? undefined : { mine: asked.mine })
  }
}
