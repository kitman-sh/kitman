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
  DefaultVerificationConcurrency,
  RunnerSettingNames,
  sameRunnerSetting,
  shownRunnerSetting,
  verificationCap
} from '@kitman/core/browser'

/** The Runner settings form: images and hosts as the text a person types. */
export type RunnerSettingsForm = {
  concurrency: number
  verificationConcurrency: number
  sandbox: RunnerSettings['sandbox']
  dockerImage: string
  checkHosts: string
  checkDockerImage: string
  checkRegistryImage: string
}

export const runnerSettingLabels: Record<RunnerSettingName, string> = {
  concurrency: 'Concurrency',
  verificationConcurrency: 'Verification concurrency',
  sandbox: 'Sandbox',
  dockerImage: 'Docker image',
  checkHosts: 'Check hosts',
  checkDockerImage: "Checks' Docker image",
  checkRegistryImage: "Checks' registry image"
}

export function runnerSettingsForm(settings: RunnerSettings): RunnerSettingsForm {
  return {
    concurrency: settings.concurrency,
    verificationConcurrency: settings.verificationConcurrency,
    sandbox: settings.sandbox,
    dockerImage: settings.dockerImage ?? '',
    checkHosts: settings.checkHosts.join(', '),
    checkDockerImage: settings.checkDockerImage ?? '',
    checkRegistryImage: settings.checkRegistryImage ?? ''
  }
}

const image = (text: string) => (text.trim() === '' ? null : text.trim())

const hosts = (text: string) =>
  text
    .split(/[,\s]+/u)
    .map(host => host.trim())
    .filter(host => host !== '')

/** Only what the form changes; an empty image clears it. */
export function runnerSettingsUpdate(settings: RunnerSettings, form: RunnerSettingsForm): RunnerSettingsUpdate {
  const next: RunnerSettings = {
    concurrency: form.concurrency,
    verificationConcurrency: form.verificationConcurrency,
    sandbox: form.sandbox,
    dockerImage: image(form.dockerImage),
    checkHosts: hosts(form.checkHosts),
    checkDockerImage: image(form.checkDockerImage),
    checkRegistryImage: image(form.checkRegistryImage)
  }

  const update: RunnerSettingsDraft = {}

  for (const setting of RunnerSettingNames)
    if (!sameRunnerSetting(next[setting], settings[setting])) copyRunnerSetting(update, next, setting)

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

type AppliedContext = { readonly shared: boolean; readonly problems: readonly Pick<RunnerProblem, 'code'>[] }

/** What the Runner applies that its settings do not say, and why. */
export function runnerSettingsNotApplied(
  settings: RunnerSettings,
  applied: RunnerAppliedSettings | undefined,
  runner: AppliedContext
) {
  if (applied === undefined) return []

  return RunnerSettingNames.flatMap(setting => {
    const appliedValue = applied[setting]

    // A Runner from before a setting reports none for it.
    if (appliedValue === undefined || sameRunnerSetting(settings[setting], appliedValue)) return []

    const reason =
      setting === 'sandbox'
        ? sandboxReason(settings, applied, runner)
        : setting === 'dockerImage' || setting === 'checkDockerImage' || setting === 'checkRegistryImage'
          ? 'images apply when the Runner restarts'
          : setting === 'verificationConcurrency' && appliedValue === verificationCap(settings)
            ? 'it runs no more Verifications at once than its concurrency'
            : setting === 'verificationConcurrency' &&
                settings.verificationConcurrency === DefaultVerificationConcurrency
              ? "at the default it runs one Verification per 3 of its machine's cores"
              : 'it applies this at its next heartbeat'

    return [`${runnerSettingLabels[setting]}: ${shownRunnerSetting(appliedValue)} now, because ${reason}.`]
  })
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
