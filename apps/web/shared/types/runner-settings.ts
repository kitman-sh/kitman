import type {
  RunnerAppliedSettings,
  RunnerProblem,
  RunnerSandboxUnavailable,
  RunnerSettingChange,
  RunnerSettingName,
  RunnerSettingValue,
  RunnerSettings,
  RunnerSettingsDraft,
  RunnerSettingsUpdate
} from '@kitman/core'
import { copyRunnerSetting, RunnerSettingNames, sameRunnerSetting, shownRunnerSetting } from '@kitman/core/browser'
import { sandboxName } from './runner-access'

/** The form's choice for a null `checkSandbox`, which a select cannot hold as a value. */
export const sameAsAgents = 'same-as-agents'

/** The Runner settings form: numbers, images and hosts as the text a person types. */
export type RunnerSettingsForm = {
  /** `auto`, or a number as typed, like `computeConcurrency`. */
  ioConcurrency: string
  computeConcurrency: string
  priority: RunnerSettings['priority']
  sandbox: RunnerSettings['sandbox']
  checkSandbox: RunnerSettings['sandbox'] | typeof sameAsAgents
  dockerImage: string
  checkHosts: string
  checkDockerImage: string
  checkRegistryImage: string
  failedWorkspaceRetentionHours: string
  disabledHarnesses: string[]
}

export const runnerSettingLabels: Record<RunnerSettingName, string> = {
  ioConcurrency: 'IO concurrency',
  computeConcurrency: 'Compute concurrency',
  priority: 'Priority',
  sandbox: 'Sandbox',
  checkSandbox: 'Checks run in',
  dockerImage: 'Docker image',
  checkHosts: 'Check hosts',
  checkDockerImage: "Checks' Docker image",
  checkRegistryImage: "Checks' registry image",
  failedWorkspaceRetentionHours: 'Failed workspace retention (hours)',
  memoryGib: 'Memory in GiB',
  cpuCores: 'Processor cores',
  previousHarnesses: 'Harnesses at their previous version',
  environmentDiskGib: 'Disk for Environments in GiB',
  disabledHarnesses: 'Disabled harnesses',
  disabledModels: 'Disabled models'
}

/** A setting's label inside a sentence, which keeps IO and GiB as they are. */
const settingInSentence = (setting: RunnerSettingName) =>
  setting === 'ioConcurrency'
    ? runnerSettingLabels[setting]
    : setting === 'memoryGib'
      ? 'memory in GiB'
      : setting === 'environmentDiskGib'
        ? 'disk for Environments in GiB'
        : setting === 'checkSandbox'
          ? 'where checks run'
          : runnerSettingLabels[setting].toLowerCase()

/** A setting's value inside a sentence, a sandbox by the name its choice has. */
const valueInSentence = (setting: RunnerSettingName, value: RunnerSettingValue) => {
  if (setting === 'checkSandbox' && value === null) return 'same as agents'

  const shown = shownRunnerSetting(value)

  return setting === 'sandbox' || setting === 'checkSandbox' ? sandboxName(shown) : shown
}

/** The sandboxes a Runner's owner can choose from, each its machine cannot run disabled with what is missing. */
export function runnerSandboxChoices(runner: {
  readonly personal: boolean
  readonly unavailable: readonly RunnerSandboxUnavailable[]
}) {
  const choice = (value: RunnerSettings['sandbox'], label = sandboxName(value), about?: string) => {
    const unavailable = runner.unavailable.find(({ backend }) => backend === value)

    const description = [
      ...(about === undefined ? [] : [about]),
      ...(unavailable === undefined ? [] : [`Unavailable: ${unavailable.missing.join('; ')}.`])
    ].join(' ')

    return {
      label,
      value,
      disabled: unavailable !== undefined,
      ...(description === '' ? undefined : { description })
    }
  }

  return [
    choice('srt'),
    choice('docker'),
    choice('vm', sandboxName('vm'), 'New, and off by default.'),
    ...(runner.personal ? [choice('host', `${sandboxName('host')}, no sandbox`)] : [])
  ]
}

export function runnerSettingsForm(settings: RunnerSettings): RunnerSettingsForm {
  return {
    ioConcurrency: String(settings.ioConcurrency),
    computeConcurrency: String(settings.computeConcurrency),
    priority: settings.priority,
    sandbox: settings.sandbox,
    checkSandbox: settings.checkSandbox ?? sameAsAgents,
    dockerImage: settings.dockerImage ?? '',
    checkHosts: settings.checkHosts.join(', '),
    checkDockerImage: settings.checkDockerImage ?? '',
    checkRegistryImage: settings.checkRegistryImage ?? '',
    failedWorkspaceRetentionHours: String(settings.failedWorkspaceRetentionHours),
    disabledHarnesses: [...(settings.disabledHarnesses ?? [])]
  }
}

const image = (text: string) => (text.trim() === '' ? null : text.trim())

const hosts = (text: string) =>
  text
    .split(/[,\s]+/u)
    .map(host => host.trim())
    .filter(host => host !== '')

/** A whole number from 1 as typed, or undefined for anything else. */
export const wholeNumberFromText = (text: string) => {
  const number = /^\s*\d+\s*$/u.test(text) ? Number(text) : Number.NaN

  return Number.isSafeInteger(number) && number >= 1 ? number : undefined
}

/** A whole number from 0 as typed, or undefined for anything else. */
export const nonNegativeWholeNumberFromText = (text: string) => {
  const number = /^\s*\d+\s*$/u.test(text) ? Number(text) : Number.NaN

  return Number.isSafeInteger(number) && number >= 0 ? number : undefined
}

/** `auto` or a whole number from 1 as typed, or undefined for anything else. */
const concurrencyFromText = (text: string) => (text.trim() === 'auto' ? 'auto' : wholeNumberFromText(text))

/** Why the form's numbers cannot be saved, by setting; empty when they can. */
export function runnerSettingsFormRefusals(form: RunnerSettingsForm) {
  return {
    ...(concurrencyFromText(form.ioConcurrency) === undefined
      ? { ioConcurrency: 'Enter auto or a whole number from 1 up.' }
      : undefined),
    ...(concurrencyFromText(form.computeConcurrency) === undefined
      ? { computeConcurrency: 'Enter auto or a whole number from 1 up.' }
      : undefined),
    ...(nonNegativeWholeNumberFromText(form.failedWorkspaceRetentionHours) === undefined
      ? { failedWorkspaceRetentionHours: 'Enter a whole number from 0 up.' }
      : undefined)
  }
}

/** A concurrency as people read it: auto with the number the Runner applies, where it reported one. */
export function shownConcurrency(setting: number | 'auto', applied: number | undefined) {
  return setting === 'auto' && applied !== undefined ? `auto (${applied} on this machine)` : String(setting)
}

/** Only what the form changes; an empty image clears it, and a number `runnerSettingsFormRefusals` refuses is left out. */
export function runnerSettingsUpdate(settings: RunnerSettings, form: RunnerSettingsForm): RunnerSettingsUpdate {
  const next: RunnerSettings = {
    ioConcurrency: concurrencyFromText(form.ioConcurrency) ?? settings.ioConcurrency,
    computeConcurrency: concurrencyFromText(form.computeConcurrency) ?? settings.computeConcurrency,
    priority: form.priority,
    sandbox: form.sandbox,
    checkSandbox: form.checkSandbox === sameAsAgents ? null : form.checkSandbox,
    dockerImage: image(form.dockerImage),
    checkHosts: hosts(form.checkHosts),
    checkDockerImage: image(form.checkDockerImage),
    checkRegistryImage: image(form.checkRegistryImage),
    failedWorkspaceRetentionHours:
      nonNegativeWholeNumberFromText(form.failedWorkspaceRetentionHours) ?? settings.failedWorkspaceRetentionHours,
    memoryGib: settings.memoryGib,
    cpuCores: settings.cpuCores,
    previousHarnesses: settings.previousHarnesses,
    environmentDiskGib: settings.environmentDiskGib
  }

  const update: RunnerSettingsDraft = {}

  for (const setting of RunnerSettingNames)
    if (!sameRunnerSetting(next[setting], settings[setting])) copyRunnerSetting(update, next, setting)

  const currentDisabledHarnesses = [...new Set(settings.disabledHarnesses ?? [])].toSorted()
  const nextDisabledHarnesses = [...new Set(form.disabledHarnesses)].toSorted()

  if (
    currentDisabledHarnesses.length !== nextDisabledHarnesses.length ||
    currentDisabledHarnesses.some((harness, index) => harness !== nextDisabledHarnesses[index])
  ) {
    update.disabledHarnesses = nextDisabledHarnesses
  }

  const changed: RunnerSettingsUpdate = update

  return changed
}

/** Why a Runner runs its agents or checks in another sandbox than the `wanted` one of its settings. */
function sandboxReason(
  work: 'agents' | 'checks',
  wanted: RunnerSettings['checkSandbox'],
  applied: RunnerAppliedSettings,
  runner: AppliedContext
) {
  if (wanted === null) return 'it applies this at its next heartbeat'

  if (wanted === 'host' && !applied.fullAccessAllowed)
    return `its machine does not allow ${work} on the host; set KITMAN_RUNNER_ALLOW_FULL_ACCESS=1 there`

  if (runner.problems.some(problem => problem.code === 'sandbox_missing'))
    return `its machine cannot run ${wanted}; see the Runner's Problems`

  if (wanted === 'vm') return 'it applies this at its next heartbeat, once its kitman is new enough to know vm'

  if (runner.shared && work === 'agents')
    return 'a shared Runner runs its agents where its machine can, in docker or else srt'

  return 'it applies this at its next heartbeat'
}

type AppliedContext = {
  readonly shared: boolean
  readonly problems: readonly Pick<RunnerProblem, 'code'>[]
}

/** Whether the Runner's kitman applies Priority: one from before Priority reports neither what it applies nor why not. */
export function runnerAppliesPriority(applied: RunnerAppliedSettings | undefined) {
  return applied === undefined || applied.priority !== undefined || applied.priorityNotApplied !== undefined
}

const priorityBeforeItsKitman = 'its kitman is from before Priority; update the Runner to apply it'

/** What a save says it changes on the Runner, and that a kitman from before Priority will not apply it. */
export function runnerSettingsSavedStatus(settings: RunnerSettings, appliesPriority = true) {
  const atHeartbeat = (['ioConcurrency', 'computeConcurrency', 'priority', 'checkHosts'] as const).flatMap(setting =>
    setting === 'priority' && !appliesPriority ? [] : [settingInSentence(setting)]
  )

  return [
    `The Runner takes ${atHeartbeat.slice(0, -1).join(', ')} and ${atHeartbeat.at(-1)} at its next heartbeat, and the sandbox for its next Steps.`,
    ...(!appliesPriority && settings.priority === 'background'
      ? ['Its kitman is from before Priority, so it never applies background: update the Runner to apply it.']
      : [])
  ].join(' ')
}

/** What the Runner applies that its settings do not say, and why. */
export function runnerSettingsNotApplied(
  settings: RunnerSettings,
  applied: RunnerAppliedSettings | undefined,
  runner: AppliedContext
) {
  if (applied === undefined) return []

  return RunnerSettingNames.flatMap(setting => {
    const appliedValue = applied[setting]

    // It reports where checks run only once it applies a choice for them; until then they run with its agents.
    if (setting === 'checkSandbox' && (appliedValue === undefined || appliedValue === null))
      return settings.checkSandbox === null || settings.checkSandbox === applied.sandbox
        ? []
        : [
            `${runnerSettingLabels[setting]}: ${valueInSentence(setting, applied.sandbox)} now, because it applies this at its next heartbeat, once its kitman is new enough to know it.`
          ]

    if (setting === 'priority' && appliedValue === undefined && settings.priority === 'background')
      return [`Priority: not applied, because ${applied.priorityNotApplied ?? priorityBeforeItsKitman}.`]

    // The page shows none of them: at `auto` or above what the machine has, what the Runner may use differs by design.
    if (setting === 'memoryGib' || setting === 'cpuCores' || setting === 'environmentDiskGib') return []

    // A Runner from before a setting reports none for it; at auto, the number it applies shows beside the setting.
    if (
      appliedValue === undefined ||
      sameRunnerSetting(settings[setting], appliedValue) ||
      ((setting === 'ioConcurrency' || setting === 'computeConcurrency') && settings[setting] === 'auto')
    )
      return []

    const reason =
      setting === 'priority' && applied.priorityNotApplied !== undefined
        ? applied.priorityNotApplied
        : setting === 'sandbox'
          ? sandboxReason('agents', settings.sandbox, applied, runner)
          : setting === 'checkSandbox'
            ? sandboxReason('checks', settings.checkSandbox, applied, runner)
            : setting === 'dockerImage' || setting === 'checkDockerImage' || setting === 'checkRegistryImage'
              ? 'images apply when the Runner restarts'
              : 'it applies this at its next heartbeat'

    return [`${runnerSettingLabels[setting]}: ${valueInSentence(setting, appliedValue)} now, because ${reason}.`]
  })
}

/**
 * Where Priority does not reach, beyond what `runnerSettingsNotApplied` says: a machine it cannot apply on while it is
 * normal, a Runner started outside its service, whose own process and host Verifications are outside its slice, and,
 * per live replica, the Docker containers its slice does not limit.
 */
export function runnerPriorityNotes(settings: RunnerSettings, applied: RunnerAppliedSettings | undefined) {
  if (applied === undefined) return []

  return [
    ...(applied.priorityNotApplied !== undefined && settings.priority === 'normal' && applied.priority !== 'background'
      ? [`Priority is not applied on its machine: ${applied.priorityNotApplied}.`]
      : []),
    ...(applied.outsideSlice === true
      ? [
          'It was started outside its service, as from a terminal, so its own process and the Verifications it runs on its host run outside its slice: Priority, and any limit set on the slice, do not reach those processes, though they reach its agent Steps and the Docker containers placed in its slice. Run it as its service, which `kitman pair` writes, to cover them too.'
        ]
      : []),
    ...(applied.containersOutsideSlice ?? []).flatMap(({ replicaName, outside }) =>
      outside.map(({ containers, reason, uncertain }) =>
        uncertain === true
          ? `On ${replicaName}: ${containers} may run outside its slice, which it cannot confirm, because ${reason}. If they do, Priority, and any limit set on the slice, do not reach them.`
          : `On ${replicaName}: ${containers} run outside its slice, because ${reason}. Priority, and any limit set on the slice, do not reach them.`
      )
    )
  ]
}

/** One history entry as a sentence: who changed which setting from what to what. */
export function runnerSettingChangeSentence(change: RunnerSettingChange, me: string | undefined) {
  const who =
    change.source === 'environment'
      ? "The Runner's environment variables"
      : change.actorId === me
        ? 'You'
        : change.actorType === 'human'
          ? `Workspace member ${change.actorId}`
          : `Agent ${change.actorId}`

  return `${who} set ${settingInSentence(change.setting)} from ${valueInSentence(change.setting, change.from)} to ${valueInSentence(change.setting, change.to)}.`
}
