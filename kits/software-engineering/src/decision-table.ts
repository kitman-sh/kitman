import { blocks } from '@kitman-sh/sdk/loop'

/** Default Workspace limit for rows per decision table (`defaultDecisionLimits.tableRows`). */
export const maxDecisionTableRows = 50

/** Maximum characters per decision table cell (`tableCellMaxLength`). */
export const maxDecisionTableCellLength = 1000

/** Maximum characters for a decision option's `action` label. */
export const maxDecisionActionLength = 60

/** Truncates text to fit a decision field limit without breaking word boundaries unnecessarily. */
export const clipDecisionText = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`

/** Builds a decision table block whose rows and cells stay within the default decision limits. */
export const decisionTable = (
  columns: readonly string[],
  rows: readonly (readonly string[])[],
  overflow?: readonly string[]
) => {
  const reserve = overflow === undefined ? 0 : 1
  const fits = rows.length + reserve <= maxDecisionTableRows
  const keep = fits ? rows.length : maxDecisionTableRows - 1 - reserve
  const hidden = rows.length - keep

  const clipped = (row: readonly string[]) => row.map(cell => clipDecisionText(cell, maxDecisionTableCellLength))

  const more =
    hidden <= 0 ? [] : [clipped([`and ${hidden} more`, ...Array.from({ length: columns.length - 1 }, () => '')])]

  return blocks.table({
    columns: clipped(columns),
    rows: [...rows.slice(0, keep).map(clipped), ...more, ...(overflow === undefined ? [] : [clipped(overflow)])]
  })
}

/** Converts a target or name into a lowercase option-id segment matching `^[a-z0-9]+(?:[-_][a-z0-9]+)*$`. */
export const optionIdSegment = (text: string, fallback: string) => {
  const slug = text
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, '_')
    .replaceAll(/^_+|_+$/gu, '')

  return slug === '' ? fallback : slug
}
