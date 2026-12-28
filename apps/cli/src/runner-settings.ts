import {
  minEnvironmentDiskGib,
  NetworkHost,
  PinnedHarnessId,
  PinnedHarnessIds,
  PinnedImage,
  RunnerExecutionBackend,
  RunnerSettingNames,
  RunnerSettings,
  RunnerSettingsUpdate,
  shownRunnerSetting,
  type RunnerAppliedSettings,
  type RunnerSettingsDraft,
  type RunnerProblemReport,
  type RunnerSettingName,
  type RunnerSettingsHistory,
  type RunnerVmWork
} from '@kitman/core'
import * as Schema from 'effect/Schema'
import { sandboxMissing } from './runner-startup'

/** The environment variables that gave a Runner's settings before Kitman kept them (KIT-186); later settings have none. */
export const settingVariables = {
  ioConcurrency: 'KITMAN_RUNNER_CONCURRENCY',
  sandbox: 'KITMAN_RUNNER_SANDBOX',
  dockerImage: 'KITMAN_RUNNER_DOCKER_IMAGE',
  checkHosts: 'KITMAN_RUNNER_CHECK_HOSTS',
  checkDockerImage: 'KITMAN_RUNNER_CHECK_DOCKER_IMAGE',
  checkRegistryImage: 'KITMAN_RUNNER_CHECK_REGISTRY_IMAGE'
} as const satisfies Partial<Record<RunnerSettingName, string>>

type EnvironmentSettingName = keyof typeof settingVariables

const environmentSettingNames = RunnerSettingNames.filter(
  (setting): setting is EnvironmentSettingName => setting in settingVariables
)

/** This machine's consent to run agents on the host, with no sandbox; Kitman cannot give it. */
export const AllowFullAccessVariable = 'KITMAN_RUNNER_ALLOW_FULL_ACCESS'

export type RunnerEnvironment = Readonly<Partial<Record<string, string | undefined>>>

const isPinnedImage = Schema.is(PinnedImage)

const isNetworkHost = Schema.is(NetworkHost)

const isBackend = Schema.is(RunnerExecutionBackend)

const isConcurrency = Schema.is(RunnerSettings.fields.ioConcurrency)

/** The variable is from when one number bounded all work: an io slot costs little, so it gives at least these. */
const fewestAdoptedIoSlots = 8

/** The setting a variable's value gives; none for a value Kitman would refuse. */
const settingFromVariable = {
  ioConcurrency: value => {
    const whole = Math.trunc(Number(value))
    const ioConcurrency = Math.max(fewestAdoptedIoSlots, whole)

    return Number.isFinite(whole) && isConcurrency(ioConcurrency) ? { ioConcurrency } : {}
  },
  sandbox: value => (isBackend(value) ? { sandbox: value } : {}),
  dockerImage: value => (isPinnedImage(value) ? { dockerImage: value } : {}),
  checkHosts: value => ({
    checkHosts: value
      .split(',')
      .map(host => host.trim())
      .filter(isNetworkHost)
  }),
  checkDockerImage: value => (isPinnedImage(value) ? { checkDockerImage: value } : {}),
  checkRegistryImage: value => (isPinnedImage(value) ? { checkRegistryImage: value } : {})
} satisfies Record<EnvironmentSettingName, (value: string) => RunnerSettingsDraft>

const variableValue = (environment: RunnerEnvironment, name: string) => {
  const value = environment[name]?.trim()

  return value === undefined || value === '' ? undefined : value
}

/**
 * The settings this machine's environment variables give, for Kitman to adopt for each one nobody has set, and the
 * variables that are set. A value Kitman would refuse is left out.
 */
export const environmentSettings = (environment: RunnerEnvironment) => {
  const settings: RunnerSettingsDraft = {}
  const variables: string[] = []

  for (const setting of environmentSettingNames) {
    const value = variableValue(environment, settingVariables[setting])

    if (value === undefined) continue

    variables.push(settingVariables[setting])
    Object.assign(settings, settingFromVariable[setting](value))
  }

  const reported: RunnerSettingsUpdate = settings

  return { settings: reported, variables }
}

/** `KITMAN_RUNNER_ALLOW_FULL_ACCESS=1`, or `KITMAN_RUNNER_SANDBOX=host`, which this machine set itself before. */
export const fullAccessAllowed = (environment: RunnerEnvironment) =>
  variableValue(environment, AllowFullAccessVariable) === '1' ||
  variableValue(environment, settingVariables.sandbox) === 'host'

const fullAccessRefused = (work: RunnerVmWork): RunnerProblemReport => ({
  code: 'full_access_refused',
  message: `Kitman asks this Runner to run ${work} on the host, which its machine does not allow, so they run in srt.`,
  fix: `To run them on the host, set ${AllowFullAccessVariable}=1 on that machine and restart the Runner; or choose srt or docker in its settings.`
})

/**
 * Where a Runner runs its agents: where its settings say if this machine can run it, on the host only with the
 * machine's consent, and a shared Runner never on the host. Otherwise the sandbox it runs now unless that is the host,
 * or another this machine can run, with the Problem that says why for a personal Runner; with none it can run, the one
 * its settings say. A shared Runner says why only for `vm`.
 */
export const appliedSandbox = (input: SandboxChoice): AppliedSandbox => {
  const runnable = (sandbox: RunnerExecutionBackend) =>
    sandbox === 'host' ? input.personal && input.fullAccessAllowed : input.available.includes(sandbox)

  const refused = input.wanted === 'host' && !(input.personal && input.fullAccessAllowed)
  const wanted: RunnerExecutionBackend = refused ? (input.personal ? 'srt' : 'docker') : input.wanted
  const refusal = refused && input.personal ? { problem: fullAccessRefused(input.work ?? 'agents') } : undefined

  if (runnable(wanted)) return { sandbox: wanted, ...refusal }

  // A shared Runner runs where it can, as it always did; nothing but its settings gives it `vm`.
  const missing =
    wanted === 'host' || (!input.personal && wanted !== 'vm')
      ? undefined
      : sandboxMissing(wanted, missingFor(input, wanted))

  const kept = input.current === undefined || input.current === 'host' ? [] : [input.current]
  const fallbacks: readonly RunnerExecutionBackend[] = input.personal ? ['srt', 'docker'] : ['docker', 'srt']
  const fallback = [...kept, ...fallbacks].find(runnable)

  if (fallback === undefined) return { sandbox: wanted, ...(missing === undefined ? undefined : { problem: missing }) }

  const problem = refusal?.problem ?? missing

  return { sandbox: fallback, ...(problem === undefined ? undefined : { problem }) }
}

const missingFor = (input: SandboxChoice, sandbox: Exclude<RunnerExecutionBackend, 'host'>) =>
  input.unavailable?.find(entry => entry.backend === sandbox)?.missing ?? ['unsupported']

/**
 * Where a Runner runs its checks: with its `agents` unless `checkSandbox` says otherwise, or `sandbox` is `vm`, which
 * its agents and its checks can each lack. Where it can run neither that nor another sandbox, still with its agents.
 */
export const appliedCheckSandbox = ({ settings, agents, ...host }: CheckSandboxChoice): AppliedSandbox => {
  const wanted = settings.checkSandbox ?? (settings.sandbox === 'vm' ? 'vm' : undefined)

  if (wanted === undefined) return { sandbox: agents }
  const applied = appliedSandbox({ ...host, wanted, current: agents, work: 'checks' })

  return host.available.includes(applied.sandbox) ? applied : { ...applied, sandbox: agents }
}

/** Two Problems, as one when their code is the same: Kitman keeps one of each code. */
export const joinedProblems = (
  first: RunnerProblemReport | undefined,
  second: RunnerProblemReport | undefined
): readonly RunnerProblemReport[] => {
  if (first === undefined || second === undefined || first.code !== second.code)
    return [first, second].filter(problem => problem !== undefined)

  const joined = (a: string, b: string) => (a === b ? a : `${a} ${b}`.slice(0, 500))

  return [{ ...first, message: joined(first.message, second.message), fix: joined(first.fix, second.fix) }]
}

type CheckSandboxChoice = Pick<SandboxChoice, 'personal' | 'available' | 'unavailable' | 'fullAccessAllowed'> & {
  readonly settings: Pick<RunnerSettings, 'sandbox' | 'checkSandbox'>
  /** Where its agents run now. */
  readonly agents: RunnerExecutionBackend
}

type SandboxChoice = {
  readonly wanted: RunnerExecutionBackend
  /** What it is chosen for; agents when left out. */
  readonly work?: RunnerVmWork
  readonly personal: boolean
  readonly available: readonly RunnerExecutionBackend[]
  /** Why each sandbox this machine lacks is missing. */
  readonly unavailable?: readonly { readonly backend: RunnerExecutionBackend; readonly missing: readonly string[] }[]
  readonly fullAccessAllowed: boolean
  /** The sandbox it runs now, kept while the one its settings say is missing, unless it is the host. */
  readonly current?: RunnerExecutionBackend
}

/** The sandbox a Runner runs its agents or checks in, and the Problem when it is not the one its settings say. */
export type AppliedSandbox = { readonly sandbox: RunnerExecutionBackend; readonly problem?: RunnerProblemReport }

/** One warning for each deprecated variable still set: Kitman keeps its setting now, and ignores the variable. */
export const deprecationWarnings = (variables: readonly string[], settings: RunnerSettings) =>
  environmentSettingNames.flatMap(setting => {
    const variable = settingVariables[setting]

    if (!variables.includes(variable)) return []

    const consent =
      setting === 'sandbox'
        ? ` While it is host, it also lets this machine run agents on the host: set ${AllowFullAccessVariable}=1 instead to keep that.`
        : ''

    return [
      `${variable} is deprecated and ignored: Kitman keeps this Runner's ${setting} (${shownRunnerSetting(settings[setting])}). Change it on the Runner's page or with \`kitman runner settings\`, then remove the variable.${consent}`
    ]
  })

const settingFlags = {
  '--io-concurrency': 'ioConcurrency',
  '--compute-concurrency': 'computeConcurrency',
  '--priority': 'priority',
  '--sandbox': 'sandbox',
  '--check-sandbox': 'checkSandbox',
  '--docker-image': 'dockerImage',
  '--check-hosts': 'checkHosts',
  '--check-docker-image': 'checkDockerImage',
  '--check-registry-image': 'checkRegistryImage',
  '--failed-workspace-retention-hours': 'failedWorkspaceRetentionHours',
  '--memory': 'memoryGib',
  '--cpu': 'cpuCores',
  '--environment-disk': 'environmentDiskGib'
} as const satisfies Record<string, RunnerSettingName>

export const isRunnerSettingFlag = (flag: string): flag is keyof typeof settingFlags => flag in settingFlags

const isSettingsUpdate = Schema.is(RunnerSettingsUpdate)

/** Checked as text, since Number rounds a long fraction to a whole number. */
const wholeNumber = (text: string) => (/^\d+$/u.test(text.trim()) ? Number(text.trim()) : Number.NaN)

const decimalNumber = (text: string) => (/^\d+(?:\.\d+)?$/u.test(text.trim()) ? Number(text.trim()) : Number.NaN)

/** The setting a `kitman runner settings` flag changes; `none` clears an image, the check hosts or the checks' sandbox. */
export const settingFromFlag = (flag: keyof typeof settingFlags, value: string): RunnerSettingsUpdate => {
  const setting = settingFlags[flag]
  const cleared = value.trim() === 'none'

  const parsed =
    setting === 'ioConcurrency' || setting === 'computeConcurrency'
      ? value.trim() === 'auto'
        ? 'auto'
        : wholeNumber(value)
      : setting === 'memoryGib' || setting === 'cpuCores' || setting === 'environmentDiskGib'
        ? value.trim() === 'auto'
          ? 'auto'
          : decimalNumber(value)
        : setting === 'failedWorkspaceRetentionHours'
          ? cleared
            ? 0
            : wholeNumber(value)
          : setting === 'checkHosts'
            ? cleared
              ? []
              : value
                  .split(',')
                  .map(host => host.trim())
                  .filter(host => host !== '')
            : setting === 'sandbox' || setting === 'priority'
              ? value.trim()
              : cleared
                ? null
                : value.trim()

  const update = { [setting]: parsed }

  if (!isSettingsUpdate(update)) throw new Error(settingFlagRefused[setting])

  return update
}

export type HarnessVersionChoices = { readonly [Harness in PinnedHarnessId]?: 'previous' | 'current' }

const isPinnedHarness = Schema.is(PinnedHarnessId)

/** What `--harness-version <harness>=previous|current` chooses. */
export const harnessVersionFromFlag = (value: string): HarnessVersionChoices => {
  const [harness, version, ...more] = value.split('=').map(part => part.trim())

  if (!isPinnedHarness(harness) || (version !== 'previous' && version !== 'current') || more.length > 0)
    throw new Error(settingFlagRefused.previousHarnesses)

  return { [harness]: version }
}

/** The Harnesses at their previous version once `choices` are made; each other keeps its own. */
export const previousHarnessesAfter = (previous: readonly PinnedHarnessId[], choices: HarnessVersionChoices) =>
  PinnedHarnessIds.filter(harness =>
    choices[harness] === undefined ? previous.includes(harness) : choices[harness] === 'previous'
  )

const settingFlagRefused: Record<RunnerSettingName, string> = {
  ioConcurrency: '--io-concurrency takes auto or a whole number from 1 up',
  computeConcurrency: '--compute-concurrency takes auto or a whole number from 1 up',
  priority: '--priority takes normal or background',
  sandbox: '--sandbox takes srt, docker, vm or host',
  checkSandbox: '--check-sandbox takes srt, docker, vm, host, or none to follow --sandbox',
  dockerImage: '--docker-image takes an image pinned by digest (name@sha256:...), or none',
  checkHosts: '--check-hosts takes comma-separated hosts, such as registry.npmjs.org,*.example.com, or none',
  checkDockerImage: '--check-docker-image takes an image pinned by digest (name@sha256:...), or none',
  checkRegistryImage: '--check-registry-image takes an image pinned by digest (name@sha256:...), or none',
  failedWorkspaceRetentionHours:
    '--failed-workspace-retention-hours takes a whole number of hours from 0 up (0 deletes immediately), or none',
  memoryGib: '--memory takes auto or a number of GiB from 1 up',
  cpuCores: '--cpu takes auto or a number of cores from 1 up',
  previousHarnesses: `--harness-version takes <harness>=previous or <harness>=current, for ${PinnedHarnessIds.join(', ')}`,
  environmentDiskGib: `--environment-disk takes auto or a number of GiB from ${minEnvironmentDiskGib} up`,
  disabledHarnesses: 'disabledHarnesses takes harness identifiers',
  disabledModels: 'disabledModels takes model identifiers'
}

/** Whether the control plane that answered `settings` keeps `setting`; one from before a setting leaves it out. */
export const keepsSetting = (settings: RunnerSettings, setting: RunnerSettingName) => Object.hasOwn(settings, setting)

/** One row per setting: what Kitman keeps, and what the Runner last reported it applies where that differs. */
export const settingRows = (settings: RunnerSettings, applied: RunnerAppliedSettings | undefined) =>
  RunnerSettingNames.filter(setting => keepsSetting(settings, setting)).map(setting => {
    const value = shownRunnerSetting(settings[setting])
    const appliedValue = applied?.[setting]

    const inEffect =
      appliedValue !== undefined
        ? shownRunnerSetting(appliedValue)
        : setting === 'priority' && applied?.priorityNotApplied !== undefined
          ? 'not applied'
          : undefined

    if (inEffect === undefined || inEffect === value) return { setting, value }

    const why = setting === 'priority' ? applied?.priorityNotApplied : undefined

    return { setting, value, applied: inEffect, ...(why === undefined ? undefined : { why }) }
  })

/** Said wherever a person sets a Runner's memory or processor, or reads what it may use. */
export const roomStartsNothing =
  'Memory and processor change nothing about what this Runner starts yet: its io and compute concurrency still decide that.'

export const changesRoom = (update: RunnerSettingsUpdate | undefined) =>
  update?.memoryGib !== undefined || update?.cpuCores !== undefined

/** What a Runner may use of its machine now, and what others use; none before it reports them. */
export const roomRow = (applied: RunnerAppliedSettings | undefined) =>
  applied?.memoryGib === undefined && applied?.cpuCores === undefined
    ? undefined
    : {
        mayUseMemoryGib: applied.memoryGib ?? 'unknown',
        mayUseCpuCores: applied.cpuCores ?? 'unknown',
        othersUseMemoryGib: applied.othersUse?.memoryGib ?? 'unknown',
        othersUseCpuCores: applied.othersUse?.cpuCores ?? 'unknown'
      }

/** One row per change, newest first. */
export const settingChangeRows = (history: RunnerSettingsHistory) =>
  history.items.map(change => ({
    changedAt: change.changedAt,
    setting: change.setting,
    from: shownRunnerSetting(change.from),
    to: shownRunnerSetting(change.to),
    by: change.source === 'environment' ? 'environment variables' : `${change.actorType}:${change.actorId}`
  }))
