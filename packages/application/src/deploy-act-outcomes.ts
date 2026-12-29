import {
  CommandResult,
  deployReportLine,
  deployScriptStatus,
  type DeployOutcome,
  type DeployStatus,
  type DeployTargetRunning
} from '@kitman/core'
import type { JsonValue } from '@kitman/core/runtime-type'
import type { runVerifications } from '@kitman/db'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type { DeliveryActOutcome } from './mission-delivery-grant'

export type DeployActEnd = { readonly outcome: DeliveryActOutcome; readonly detail?: string | undefined }

type DeployCommand = Pick<typeof runVerifications.$inferSelect, 'commandJson' | 'deployJson'>

/** How a deploy of a tag ended when its target went back to `previous`, which its act does not name otherwise. */
const rolledBackTo = (previous: DeployTargetRunning['tag'] | undefined, detail: string | undefined): DeployActEnd => ({
  outcome: 'rolled_back',
  detail: [previous === undefined ? undefined : `Rolled back to ${previous}`, detail]
    .filter(part => part !== undefined && part !== '')
    .join(': ')
})

const scriptEnd = (result: Extract<CommandResult, { readonly status: 'exited' }>) => {
  const output = `${result.outputTail}\n${result.lastLine}`

  return {
    status: deployScriptStatus(result.exitCode, output),
    detail:
      deployReportLine(output).replace(/^kitman-deploy: \S+ /u, '') || `It exited with exit code ${result.exitCode}`
  }
}

/**
 * How a `deploy` command alone settles its deploy's act. Undefined where what follows says it: the Run records the
 * Deploy, or a `deploy` Event reports it.
 */
export const commandedDeployEnd = (
  { commandJson }: Pick<DeployCommand, 'commandJson'>,
  result: CommandResult
): DeployActEnd | undefined => {
  switch (result.status) {
    case 'missing':
      return undefined
    case 'interrupted':
      return { outcome: 'failed', detail: 'Its Runner stopped while the deploy command ran' }
    case 'exited': {
      const { status, detail } = scriptEnd(result)

      if (status === 'published') return { outcome: status, detail }

      return status === 'rolled_back' ? rolledBackTo(commandJson?.args?.[1], detail) : undefined
    }
  }
}

/** How a `runDeploy` Step settles its deploy's act; undefined with no `deploy` command, as a `deploy` Event reports it. */
export const scriptedDeployEnd = (
  { deployJson }: Pick<DeployCommand, 'deployJson'>,
  { status, exitCode, detail }: DeployOutcome
): DeployActEnd | undefined => {
  if (status === 'none') return undefined

  if (status === 'rolled_back') return rolledBackTo(deployJson?.previousTag, detail)

  return { outcome: status === 'failed' && exitCode === undefined ? 'timed_out' : status, detail }
}

const decodeCommandResult = Schema.decodeUnknownOption(CommandResult)

/**
 * How a Deploy the Run recorded settles its act. A Deploy whose export failed is recorded as `deployed`, so what the
 * Run's latest `deploy` command to the target came to, `commanded`, tells the two apart.
 */
export const recordedDeployEnd = (
  {
    status,
    tag,
    detail
  }: { readonly status: DeployStatus; readonly tag: string; readonly detail?: string | undefined },
  commanded: JsonValue | null | undefined
): DeployActEnd => {
  if (status === 'rolled_back') return rolledBackTo(tag, detail)

  const result = Option.getOrUndefined(decodeCommandResult(commanded))
  const exportFailed = result?.status === 'exited' && scriptEnd(result).status === 'export_failed'

  return { outcome: status === 'deployed' && exportFailed ? 'export_failed' : status, detail }
}
