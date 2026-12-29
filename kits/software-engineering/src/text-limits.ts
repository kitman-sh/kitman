import * as Schema from 'effect/Schema'

/** Text an agent writes into an Output, bounded so its brief shows the limit and Kitman refuses a longer one. */
const bounded = (maxLength: number, description: string) =>
  Schema.String.check(Schema.isMaxLength(maxLength)).annotate({ description })

const oneSentenceLength = 300

export const OneSentence = bounded(oneSentenceLength, `One sentence, at most ${oneSentenceLength} characters.`)

/** `text` cut to what `OneSentence` takes. */
export const withinOneSentence = (text: string) =>
  text.length <= oneSentenceLength ? text : `${text.slice(0, oneSentenceLength - 1)}…`

/** A summary that becomes a ChangeRequest's description. */
export const ChangeRequestSummary = bounded(3000, 'At most 3,000 characters.')

export const FindingDetail = bounded(1200, 'At most 1,200 characters.')

/** A claim, or a criterion's answer. */
export const ShortStatement = bounded(400, 'One or two sentences, at most 400 characters.')

export const Reason = bounded(600, 'At most 600 characters.')
