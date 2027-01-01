import * as Schema from 'effect/Schema'
import { Timestamp } from './common'
import { DeployFilesApproval } from './deploy-review'
import { isString, type JsonValue } from './runtime-type'

export const deployEvent = 'deploy'

export const deployFinishedEvent = 'deploy.finished'

/** The Deploy Target a `deploy` Event that names none deployed to. */
export const defaultDeployTarget = 'production'

export const DeployTargetName = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(100),
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/u)
)

/** A tag or revision that is not blank; it is stored trimmed. */
export const DeployRef = Schema.String.check(Schema.isPattern(/\S/u))

export const DeployStatuses = ['deployed', 'failed', 'rolled_back', 'rollback_failed'] as const

export const DeployStatus = Schema.Literals(DeployStatuses)

export type DeployStatus = typeof DeployStatus.Type

/** The statuses that leave a target running the Deploy's tag: for `rolled_back`, the tag rolled back to. */
export const RunningDeployStatuses = ['deployed', 'rolled_back'] as const

export const runsDeployedTag = (status: DeployStatus) => RunningDeployStatuses.some(running => running === status)

const successWords = new Set(['success', 'succeeded', 'successful', 'passed', 'ok'])

const failureWords = new Set([
  'failure',
  'error',
  'errored',
  'cancelled',
  'canceled',
  'aborted',
  'timed_out',
  'timeout'
])

/** A `deploy` Event's status, in CI's own words too, as a Deploy's: `deployed` when left out, none for an unknown word. */
export const deployStatusOf = (status: JsonValue | undefined): DeployStatus | undefined => {
  if (status === undefined || status === null) return 'deployed'

  if (!isString(status)) return undefined
  const word = status.trim().toLowerCase()

  if (successWords.has(word)) return 'deployed'

  if (failureWords.has(word)) return 'failed'

  return DeployStatuses.find(known => known === word)
}

const deployReport = /^kitman-deploy: (deployed|published|failed|rolled_back|rollback_failed|export_failed) /u

/** A deploy script's last `kitman-deploy: <status> <detail>` line, which the other stream's output can follow. */
export const deployReportLine = (output: string) =>
  output
    .split('\n')
    .map(line => line.trim())
    .findLast(line => deployReport.test(line)) ?? ''

/**
 * A deploy script's documented exit codes: 0 succeeded, deploying unless it reports it only `published` a release
 * candidate; 1 failed before production changed; 4 deployed when it reports `export_failed`; any other exit, or none,
 * is a failure too.
 */
export const deployScriptStatus = (exitCode: number | undefined, output: string) => {
  switch (exitCode) {
    case 0:
      return deployReportLine(output).startsWith('kitman-deploy: published ') ? 'published' : 'deployed'
    case 2:
      return 'rolled_back'
    case 3:
      return 'rollback_failed'
    case 4:
      return deployReportLine(output).startsWith('kitman-deploy: export_failed ') ? 'export_failed' : 'failed'
    default:
      return 'failed'
  }
}

/** `run` when a Loop's `recordDeploy` Step recorded it, `event` when a `deploy` Event did. */
export const DeploySource = Schema.Literals(['run', 'event'])

export const Deploy = Schema.Struct({
  id: Schema.String,
  workspaceId: Schema.String,
  teamId: Schema.optionalKey(Schema.String),
  repoBindingId: Schema.String,
  /** The repository's `owner/name`. */
  repository: Schema.String,
  target: Schema.String,
  tag: Schema.String,
  /** The commit deployed; absent when neither the deploy nor a Release of its tag named one. */
  revision: Schema.optionalKey(Schema.String),
  /** The released tag that supplied the deploy script, on a target that names Runners; absent for any other. */
  scriptTag: Schema.optionalKey(Schema.String),
  status: DeployStatus,
  detail: Schema.optionalKey(Schema.String),
  source: DeploySource,
  /** The Run whose `recordDeploy` Step recorded it. */
  runId: Schema.optionalKey(Schema.String),
  /** The `deploy` Event it came from. */
  eventId: Schema.optionalKey(Schema.String),
  deployedAt: Timestamp
})

export type Deploy = typeof Deploy.Type

export const DeployList = Schema.Struct({ items: Schema.Array(Deploy) })

export type DeployList = typeof DeployList.Type

/** What a Deploy Target runs: its latest `deployed` or `rolled_back` Deploy's tag and revision, and since when. */
export const DeployTargetRunning = Schema.Struct({
  tag: Schema.String,
  revision: Schema.optionalKey(Schema.String),
  since: Timestamp
})

export type DeployTargetRunning = typeof DeployTargetRunning.Type

/** A later Release that contains a failed Release's merge revision and deployed to the same Deploy Target. */
export const DeployedByRelease = Schema.Struct({
  /** The later Release Run's id; absent only when a forge-discovered release deployed via CI Event with no Run. */
  runId: Schema.optionalKey(Schema.String),
  tag: Schema.String,
  target: Schema.String
})

export type DeployedByRelease = typeof DeployedByRelease.Type

/** An online Runner that may take a deploy needing its SSH agent, which holds no key (`empty`) or does not answer. */
export const UnusableSshAgent = Schema.Struct({
  runner: Schema.String,
  state: Schema.Literals(['empty', 'unreachable'])
})

export type UnusableSshAgent = typeof UnusableSshAgent.Type

/** A Runner a Deploy Target names; its name is its id once Kitman no longer has the Runner. */
export const DeployTargetRunner = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  /** `deploy` for a Runner that takes only deploys; absent for one that takes any work. */
  role: Schema.optionalKey(Schema.Literal('deploy')),
  /** The variables its machine accepts the target's deploys with, as it last reported; absent until it accepts them. */
  accepts: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Set for one removed, or that no longer serves the repository, which gets none of its deploys. */
  outOfReach: Schema.optionalKey(Schema.Literal(true))
})

export type DeployTargetRunner = typeof DeployTargetRunner.Type

/** What the machine of each Runner a Deploy Target names must accept, itself, before it runs the target's deploys. */
export const DeployTargetConsent = Schema.Struct({
  /** The repository with its forge, such as `github.com/acme/app`. */
  repository: Schema.String,
  /** What its deploys set beside their target: its Secrets the reader may see, and what its newest deploy's Loop set. */
  variables: Schema.Array(Schema.String)
})

export type DeployTargetConsent = typeof DeployTargetConsent.Type

export const DeployTargetState = Schema.Struct({
  target: Schema.String,
  /** Whether the repository's ordered list names it. */
  listed: Schema.Boolean,
  /** The only Runners that deploy to it; absent when it names none, where its Run's requester's personal Runner does. */
  runners: Schema.optionalKey(Schema.Array(DeployTargetRunner)),
  /** Absent when it names no Runners, or no machine can accept a repository or target of its name. */
  consent: Schema.optionalKey(DeployTargetConsent),
  /** The deploy files last approved for it; absent until a person approved some. */
  approval: Schema.optionalKey(DeployFilesApproval),
  /** Absent until a Deploy left it running a tag Kitman knows. */
  running: Schema.optionalKey(DeployTargetRunning),
  /** Its latest Deploy, whatever its status. */
  latest: Schema.optionalKey(Deploy)
})

export type DeployTargetState = typeof DeployTargetState.Type

/** The Deploy Targets a repository lists, in its order, then the others `named`, by name. */
export const orderedDeployTargets = (order: readonly string[], named: readonly string[]) => [
  ...order,
  ...named.filter(target => !order.includes(target)).sort()
]

/** A repository's Deploy Targets: those it lists, in its order, then any others with a Deploy or Runners, by name. */
export const DeployTargets = Schema.Struct({
  repoBindingId: Schema.String,
  repository: Schema.String,
  /** The repository's ordered list, as set. */
  order: Schema.Array(Schema.String),
  targets: Schema.Array(DeployTargetState)
})

export type DeployTargets = typeof DeployTargets.Type

export const DeployTargetsUpdate = Schema.Struct({
  targets: Schema.Array(DeployTargetName).check(Schema.isMaxLength(50))
})

export type DeployTargetsUpdate = typeof DeployTargetsUpdate.Type

/** The Runners a Deploy Target names from now on, by id; with none, it deploys as one that never named any. */
export const DeployTargetRunnersUpdate = Schema.Struct({
  target: DeployTargetName,
  runners: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160))).check(
    Schema.isMaxLength(20)
  )
})

export type DeployTargetRunnersUpdate = typeof DeployTargetRunnersUpdate.Type
