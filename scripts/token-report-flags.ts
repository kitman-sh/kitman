import { assumedModels } from './token-report-cost'
import { dateRange } from './token-report-runs'

/** The report's flags; undefined when one is missing or makes no sense. */
export const reportFlags = (argv: readonly string[], now: number) => {
  const values = (name: string) =>
    argv.flatMap((arg, index) => {
      const value = argv[index + 1] ?? ''

      return arg === `--${name}` ? [value.startsWith('--') ? '' : value] : []
    })

  const flag = (name: string) => values(name)[0]
  const workspaceId = flag('workspace')
  const teamId = flag('team')
  const limit = Number(flag('limit') ?? '15')
  const range = dateRange({ start: flag('start'), end: flag('end'), days: Number(flag('days') ?? '7'), now })
  const assumed = assumedModels(values('assume-model'))

  if (!workspaceId || teamId === '' || !Number.isInteger(limit) || limit < 1) return undefined

  return range === undefined || assumed === undefined
    ? undefined
    : { workspaceId, range, assumed, limit, ...(teamId === undefined ? undefined : { teamId }) }
}
