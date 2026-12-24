import type {
  RunnerAppliedSettings,
  RunnerProblem,
  RunnerSettingChange,
  RunnerSettingName,
  RunnerSettings,
  RunnerSettingsDraft,
  RunnerSettingsUpdate
} from '@kitman/core'
import {
  copyRunnerSetting,
  legacyRunnerSettings,
  LegacyRunnerMaxConcurrency,
  RunnerSettingNames,
  sameRunnerSetting,
  shownRunnerSetting,
  verificationCap
} from '@kitman/core/browser'

/** The Runner settings form: numbers, images and hosts as the text a person types. */
export type RunnerSettingsForm = {
  concurrency: string
  /** `auto`, or a number as typed. */
  verificationConcurrency: string
  priority: RunnerSettings['priority']
  sandbox: RunnerSettings['sandbox']
  dockerImage: string
  checkHosts: string
  checkDockerImage: string
  checkRegistryImage: string
  failedWorkspaceRetentionHours: string
  disabledHarnesses: string[]
}

export const runnerSettingLabels: Record<RunnerSettingName, string> = {
  concurrency: 'Concurrency',
  verificationConcurrency: 'Verification concurrency',
  priority: 'Priority',
  sandbox: 'Sandbox',
  dockerImage: 'Docker image',
  checkHosts: 'Check hosts',
  checkDockerImage: "Checks' Docker image",
  checkRegistryImage: "Checks' registry image",
  failedWorkspaceRetentionHours: 'Failed workspace retention (hours)',
  disabledHarnesses: 'Disabled harnesses',
  disabledModels: 'Disabled models'
}

export function runnerSettingsForm(settings: RunnerSettings): RunnerSettingsForm {
  return {
    concurrency: String(settings.concurrency),
    verificationConcurrency: String(settings.verificationConcurrency),
    priority: settings.priority,
    sandbox: settings.sandbox,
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

const verificationConcurrencyFromText = (text: string) => (text.trim() === 'auto' ? 'auto' : wholeNumberFromText(text))

/** Why the form's numbers cannot be saved, by setting; empty when they can. */
export function runnerSettingsFormRefusals(form: RunnerSettingsForm) {
  return {
    ...(wholeNumberFromText(form.concurrency) === undefined
      ? { concurrency: 'Enter a whole number from 1 up.' }
      : undefined),
    ...(verificationConcurrencyFromText(form.verificationConcurrency) === undefined
      ? { verificationConcurrency: 'Enter a whole number from 1 up.' }
      : undefined),
    ...(nonNegativeWholeNumberFromText(form.failedWorkspaceRetentionHours) === undefined
      ? { failedWorkspaceRetentionHours: 'Enter a whole number from 0 up.' }
      : undefined)
  }
}

/** Verification concurrency as people read it: auto with the number the Runner applies, where it reported one. */
export function shownVerificationConcurrency(
  setting: RunnerSettings['verificationConcurrency'],
  applied: number | undefined
) {
  return setting === 'auto' && applied !== undefined ? `auto (${applied} on this machine)` : String(setting)
}

/** Only what the form changes; an empty image clears it, and a number `runnerSettingsFormRefusals` refuses is left out. */
export function runnerSettingsUpdate(settings: RunnerSettings, form: RunnerSettingsForm): RunnerSettingsUpdate {
  const next: RunnerSettings = {
    concurrency: wholeNumberFromText(form.concurrency) ?? settings.concurrency,
    verificationConcurrency:
      verificationConcurrencyFromText(form.verificationConcurrency) ?? settings.verificationConcurrency,
    priority: form.priority,
    sandbox: form.sandbox,
    dockerImage: image(form.dockerImage),
    checkHosts: hosts(form.checkHosts),
    checkDockerImage: image(form.checkDockerImage),
    checkRegistryImage: image(form.checkRegistryImage),
    failedWorkspaceRetentionHours:
      nonNegativeWholeNumberFromText(form.failedWorkspaceRetentionHours) ?? settings.failedWorkspaceRetentionHours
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

/** Why a Runner runs its agents in another sandbox than its settings say. */
function sandboxReason(settings: RunnerSettings, applied: RunnerAppliedSettings, runner: AppliedContext) {
  if (settings.sandbox === 'host' && !applied.fullAccessAllowed)
    return 'its machine does not allow agents on the host; set KITMAN_RUNNER_ALLOW_FULL_ACCESS=1 there'

  if (runner.problems.some(problem => problem.code === 'sandbox_missing'))
    return `its machine cannot run ${settings.sandbox}; see the Runner's Problems`

  if (runner.shared) return 'a shared Runner runs its agents where its machine can, in docker or else srt'

  return 'it applies this at its next heartbeat'
}

type AppliedContext = {
  readonly shared: boolean
  readonly problems: readonly Pick<RunnerProblem, 'code'>[]
  /** Its kitman reads verification concurrency `auto` and concurrency above 32. */
  readonly readsAutoSettings: boolean
}

/** Each setting a Runner that does not read `auto` runs otherwise until it is updated, with the reason. */
export function runnerSettingsLimitedByVersion(
  settings: RunnerSettings,
  readsAutoSettings: boolean
): Partial<Record<RunnerSettingName, string>> {
  if (readsAutoSettings) return {}

  const sent = legacyRunnerSettings(settings)

  return {
    ...(sent.concurrency === settings.concurrency
      ? undefined
      : {
          concurrency: `its kitman, from 0.43.x or before, runs at most ${LegacyRunnerMaxConcurrency}; update the Runner to apply this`
        }),
    ...(settings.verificationConcurrency === 'auto' || settings.verificationConcurrency < LegacyRunnerMaxConcurrency
      ? undefined
      : {
          verificationConcurrency:
            settings.verificationConcurrency === LegacyRunnerMaxConcurrency
              ? `its kitman, if 0.43.x, reads ${LegacyRunnerMaxConcurrency} as auto; update the Runner to apply this`
              : `its kitman, from 0.43.x or before, takes at most ${LegacyRunnerMaxConcurrency}; update the Runner to apply this`
        })
  }
}

/** Whether the Runner's kitman applies Priority: one from before Priority reports neither what it applies nor why not. */
export function runnerAppliesPriority(applied: RunnerAppliedSettings | undefined) {
  return applied === undefined || applied.priority !== undefined || applied.priorityNotApplied !== undefined
}

const priorityBeforeItsKitman = 'its kitman is from before Priority; update the Runner to apply it'

/** What a save says it changes on the Runner, and what its kitman will not apply until it is updated. */
export function runnerSettingsSavedStatus(
  settings: RunnerSettings,
  readsAutoSettings: boolean,
  appliesPriority = true
) {
  const limits = {
    ...runnerSettingsLimitedByVersion(settings, readsAutoSettings),
    ...(appliesPriority ? undefined : { priority: priorityBeforeItsKitman })
  }

  const label = (setting: RunnerSettingName) => runnerSettingLabels[setting].toLowerCase()

  // Only 0.43.x reads 32 as auto; an older kitman applies it.
  const readAsAuto =
    limits.verificationConcurrency !== undefined && settings.verificationConcurrency === LegacyRunnerMaxConcurrency

  const neverApplied = (setting: RunnerSettingName) =>
    limits[setting] !== undefined && !(setting === 'verificationConcurrency' && readAsAuto)

  const limited = RunnerSettingNames.filter(setting => setting !== 'priority' && neverApplied(setting)).map(label)

  const atHeartbeat = (['concurrency', 'verificationConcurrency', 'priority', 'checkHosts'] as const).flatMap(
    setting => (neverApplied(setting) ? [] : [label(setting)])
  )

  return [
    `The Runner takes ${[atHeartbeat.slice(0, -1).join(', '), atHeartbeat.at(-1)].filter(Boolean).join(' and ')} at its next heartbeat, and the sandbox for its next Steps.`,
    ...(limited.length === 0
      ? []
      : [
          `Its kitman, from 0.43.x or before, never applies its ${limited.join(' and ')}: update the Runner to apply ${limited.length === 1 ? 'it' : 'them'}.`
        ]),
    ...(!appliesPriority && settings.priority === 'background'
      ? ['Its kitman is from before Priority, so it never applies background: update the Runner to apply it.']
      : []),
    ...(readAsAuto
      ? [
          `If its kitman is 0.43.x, it reads verification concurrency ${LegacyRunnerMaxConcurrency} as auto until the Runner is updated.`
        ]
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

    if (setting === 'priority' && appliedValue === undefined && settings.priority === 'background')
      return [`Priority: not applied, because ${applied.priorityNotApplied ?? priorityBeforeItsKitman}.`]

    // A Runner from before a setting reports none for it; at auto, the number it applies shows beside the setting.
    if (
      appliedValue === undefined ||
      sameRunnerSetting(settings[setting], appliedValue) ||
      (setting === 'verificationConcurrency' && settings.verificationConcurrency === 'auto')
    )
      return []

    const reason =
      setting === 'verificationConcurrency' && appliedValue === verificationCap(settings)
        ? 'it runs no more Verifications at once than its concurrency'
        : (runnerSettingsLimitedByVersion(settings, runner.readsAutoSettings)[setting] ??
          (setting === 'priority' && applied.priorityNotApplied !== undefined
            ? applied.priorityNotApplied
            : setting === 'sandbox'
              ? sandboxReason(settings, applied, runner)
              : setting === 'dockerImage' || setting === 'checkDockerImage' || setting === 'checkRegistryImage'
                ? 'images apply when the Runner restarts'
                : 'it applies this at its next heartbeat'))

    return [`${runnerSettingLabels[setting]}: ${shownRunnerSetting(appliedValue)} now, because ${reason}.`]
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

  return `${who} set ${runnerSettingLabels[change.setting].toLowerCase()} from ${shownRunnerSetting(change.from)} to ${shownRunnerSetting(change.to)}.`
}
