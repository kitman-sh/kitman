import * as Schema from 'effect/Schema'
import { ChangeRequestSummary, ShortStatement } from './text-limits'

const notBlank = Schema.isPattern(/\S/u)

/** What an investigation found, and what shows it. */
export const Conclusion = Schema.Struct({
  text: ChangeRequestSummary.check(notBlank),
  /** Each a file and line, a URL or a command that was run. */
  sources: Schema.NonEmptyArray(ShortStatement.check(notBlank))
})

export type Conclusion = typeof Conclusion.Type

/** The conclusion as claims, for Review to check against the change and its sources. */
export const conclusionClaims = ({ text, sources }: Conclusion): readonly string[] => [
  `Conclusion: ${text}`,
  ...sources.map(source => `Source of the conclusion: ${source}`)
]

export const conclusionSection = (conclusion: Conclusion | undefined): readonly string[] =>
  conclusion === undefined
    ? []
    : [
        '## Conclusion',
        conclusion.text,
        ['Sources:', '', ...conclusion.sources.map(source => `- ${source}`)].join('\n')
      ]

export const conclusionGuidance =
  'Give `conclusion`: its `text` is the answer you reached, and its `sources` are what shows it, each a file and line, a URL without a query, or a command you ran. Kitman records both, and an investigation without them cannot land.'

export const revisedConclusionGuidance = (conclusion: Conclusion) =>
  [
    'The investigation concludes this. When your fix changes the conclusion or its sources, give it anew, whole, in `conclusion`; otherwise leave that out:',
    ...conclusionClaims(conclusion).map(claim => `- ${claim}`)
  ].join('\n')
