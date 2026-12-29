import * as Schema from 'effect/Schema'
import { Reason } from './text-limits'

/** How much of a plan's work a person sees, and why. */
export const UiWork = Schema.Struct({
  level: Schema.Literals(['none', 'minor', 'needs_design']),
  reason: Reason.check(Schema.isPattern(/\S/))
})

export type UiWork = typeof UiWork.Type

export const uiWorkLevels = [
  '- `needs_design`: a new screen, a new flow, a layout change or a new component pattern.',
  '- `minor`: copy, spacing, or reuse of existing components where they already belong.',
  '- `none`: nothing a person sees changes.',
  '- When unsure, `needs_design`.'
].join('\n')

/** The section of the plan's Markdown a person and the plan reviewer read it in. */
export const uiWorkText = ({ level, reason }: UiWork) => ['## UI work', `\`${level}\`: ${reason}`]

export const uiWorkChange = (before: UiWork, after: UiWork) =>
  before.level === after.level
    ? []
    : [`- Changed the UI work from \`${before.level}\` to \`${after.level}\`: ${after.reason}`]
