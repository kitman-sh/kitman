import type { LeftOutChoice, ModelRoutingChoice, WorkDomain, WorkspaceModelRouting } from '@kitman/core'
import { WorkDomains } from '@kitman/core'
import { signInWords } from '@kitman/core/run-queue'

export type RoutingCommandOptions = {
  readonly domain?: WorkDomain
  readonly json: boolean
  readonly apiUrl?: string
  readonly workspace?: string
}

export const parseRoutingArgs = (
  args: readonly string[]
):
  | { readonly ok: true; readonly options: RoutingCommandOptions }
  | { readonly ok: false; readonly message: string } => {
  let domain: WorkDomain | undefined
  let json = false
  let apiUrl: string | undefined
  let workspace: string | undefined

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]

    if (arg === '--json') {
      json = true
    } else if (arg === '--domain') {
      const value = args[++index]

      if (!value || value.startsWith('--')) return { ok: false, message: '--domain requires a domain value' }

      const matched = WorkDomains.find(candidate => candidate === value)

      if (matched === undefined) {
        return {
          ok: false,
          message: `Unknown domain ${value}; expected one of ${WorkDomains.join(', ')}`
        }
      }

      domain = matched
    } else if (arg === '--api-url') {
      const value = args[++index]

      if (!value || value.startsWith('--')) return { ok: false, message: '--api-url requires a value' }
      apiUrl = value
    } else if (arg === '--workspace') {
      const value = args[++index]

      if (!value || value.startsWith('--')) return { ok: false, message: '--workspace requires a value' }
      workspace = value
    } else if (arg !== undefined) {
      return { ok: false, message: `Unknown option for routing: ${arg}` }
    }
  }

  return {
    ok: true,
    options: {
      ...(domain === undefined ? undefined : { domain }),
      json,
      ...(apiUrl === undefined ? undefined : { apiUrl }),
      ...(workspace === undefined ? undefined : { workspace })
    }
  }
}

const formatChoice = (choice: ModelRoutingChoice): string => {
  if (choice.harness !== undefined && choice.model !== undefined) return `${choice.harness}/${choice.model}`

  if (choice.harness !== undefined) return choice.harness

  if (choice.model !== undefined) return choice.model

  return 'default'
}

const leftOutReasons: Record<LeftOutChoice['reason'], string> = { not_accepted: 'not accepted' }

const formatLeftOut = (choice: LeftOutChoice): string => `${formatChoice(choice)} (${leftOutReasons[choice.reason]})`

export const formatWorkspaceModelRouting = (routing: WorkspaceModelRouting): string => {
  const posture = routing.policy.posture ?? 'best'
  const crossVendor = routing.policy.crossVendorReview === false ? 'off' : 'on'
  const fleetHarnesses = routing.fleet.harnesses.length > 0 ? routing.fleet.harnesses.join(', ') : 'none'
  const runnerNoun = routing.fleet.onlineRunnerCount === 1 ? 'online runner' : 'online runners'

  const lines: string[] = [
    `Posture: ${posture} · Cross-vendor review: ${crossVendor}`,
    `Fleet: ${routing.fleet.onlineRunnerCount} ${runnerNoun} · harnesses: ${fleetHarnesses}`
  ]

  for (const runner of routing.fleet.runners) {
    const offered = runner.harnesses.length > 0 ? runner.harnesses.join(', ') : 'none'
    const extras: string[] = []

    if (runner.disabledHarnesses.length > 0) extras.push(`disabled: ${runner.disabledHarnesses.join(', ')}`)

    if (runner.holds.length > 0)
      extras.push(`held: ${runner.holds.map(hold => `${hold.harness} (${hold.reason})`).join(', ')}`)

    const suffix = extras.length > 0 ? ` (${extras.join('; ')})` : ''
    lines.push(`  - ${runner.name}: ${offered}${suffix}`)
  }

  if (routing.providerAcceptance !== undefined && routing.providerAcceptance.length > 0) {
    lines.push('Providers that need an admin’s acceptance:')

    for (const { id, label, terms, accepted } of routing.providerAcceptance)
      lines.push(`  - ${id}: ${accepted ? 'accepted' : 'not accepted'} · ${label}. ${terms}`)
  }

  lines.push('')

  const rows = routing.preview.cells.map(cell => ({
    role: cell.role,
    domain: cell.domain,
    primary: cell.choices.length === 0 ? 'none' : formatChoice(cell.primary),
    fallbacks: cell.choices.length > 1 ? cell.choices.slice(1).map(formatChoice).join(' -> ') : '-',
    availability:
      cell.missingSignIns === undefined || cell.missingSignIns.length === 0
        ? cell.availability
        : `${cell.availability} (no online Runner is signed in to ${signInWords(cell.missingSignIns)})`,
    leftOut: cell.leftOut === undefined ? '-' : cell.leftOut.map(formatLeftOut).join(', ')
  }))

  if (rows.length === 0) {
    lines.push('No routing preview cells.')

    return lines.join('\n')
  }

  const headers = {
    role: 'ROLE',
    domain: 'DOMAIN',
    primary: 'PRIMARY',
    fallbacks: 'FALLBACKS',
    availability: 'AVAILABILITY',
    leftOut: 'LEFT OUT'
  }

  const anyLeftOut = routing.preview.cells.some(cell => cell.leftOut !== undefined)

  const widths = {
    role: Math.max(headers.role.length, ...rows.map(row => row.role.length)),
    domain: Math.max(headers.domain.length, ...rows.map(row => row.domain.length)),
    primary: Math.max(headers.primary.length, ...rows.map(row => row.primary.length)),
    fallbacks: Math.max(headers.fallbacks.length, ...rows.map(row => row.fallbacks.length)),
    availability: Math.max(headers.availability.length, ...rows.map(row => row.availability.length))
  }

  const pad = (value: string, width: number) => value.padEnd(width)

  for (const row of [headers, ...rows]) {
    const availability = anyLeftOut ? `${pad(row.availability, widths.availability)}  ${row.leftOut}` : row.availability

    lines.push(
      `${pad(row.role, widths.role)}  ${pad(row.domain, widths.domain)}  ${pad(row.primary, widths.primary)}  ${pad(row.fallbacks, widths.fallbacks)}  ${availability}`
    )
  }

  return lines.join('\n')
}
