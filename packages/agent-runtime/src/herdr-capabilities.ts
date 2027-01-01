import {
  type AcceptedDeploy,
  type DetectedHarnessId,
  DetectedHarnessIds,
  harnessRunsInVm,
  type HarnessProviders,
  type HarnessWaysIn,
  runnerDefaultHarness,
  type SshAgentState,
  type ProjectPlatform,
  type RepoBinding,
  type RunnerCapabilities,
  type RunnerExecutionBackend,
  type RunSandbox
} from '@kitman/core'
import type { DockerBuildSupport } from './docker-build-probe'
import { harnessAdapter } from './harness-adapters'
import type { HarnessDetection } from './harness-detection'
import { herdrNativeExtensionIds } from './native-extensions'
import { deployProjectPlatforms, hostProjectPlatforms, type SandboxHost } from './sandbox-host'
import { harnessesUnsupportedInDocker, harnessesUnsupportedInSrt } from './srt-sandbox'

/** A RepoBinding this Runner probed, and whether it reached the repository the way its clone would. */
export type RepositoryReached = {
  readonly repoBinding: Pick<RepoBinding, 'id' | 'provider' | 'host' | 'credentialRefs'>
  readonly reachable: boolean
}

type HerdrRunnerProfile = {
  readonly harnesses: HarnessDetection
  /** RepoBindings it probed; one it has not is left out, so Kitman does not count it unreachable. */
  readonly reached?: readonly RepositoryReached[]
  readonly fullAccess?: boolean
  /** The SSH agent of its machine; left out while nothing asked it. */
  readonly sshAgent?: SshAgentState
  /** What the host enforces; without it, only `host`. */
  readonly sandbox?: SandboxHost
  /** A shared Runner takes agent Steps only where it can sandbox them. */
  readonly shared?: boolean
  /** Runs the agents that do not run in `vm`; itself `vm` where the machine has nothing else for them. */
  readonly agentSandbox?: RunnerExecutionBackend
  /** Whether the agents that can run in `vm` do. */
  readonly agentsInVm?: boolean
  /** Where it can run the agents and the checks of a Run a person started in a sandbox of their choice. */
  readonly runSandboxes?: { readonly agents: readonly RunSandbox[]; readonly checks: readonly RunSandbox[] }
  /** What it can sign each Harness in with in `vm`. */
  readonly waysInVm?: HarnessWaysIn
  /** The Harnesses an API key signs in where its agents run outside `vm`. */
  readonly harnessKeys?: HarnessProviders
  /** The platforms whose projects it runs; what its host runs by default. */
  readonly projectPlatforms?: readonly ProjectPlatform[]
  /** The Harnesses that start in srt, which it reports when it runs macOS projects. */
  readonly harnessesInSrt?: readonly string[]
  /** The deploys its machine accepts. */
  readonly acceptedDeploys?: readonly AcceptedDeploy[]
  /** What it found of Docker in its Environments; left out until it has tried. */
  readonly dockerBuild?: DockerBuildSupport
}

const unsupportedIn = { host: [], srt: harnessesUnsupportedInSrt, docker: harnessesUnsupportedInDocker }

const notOffered = (harness: DetectedHarnessId, sandbox: RunnerExecutionBackend | undefined) => {
  if (sandbox === 'vm')
    return `${harness} cannot run in vm ${harnessRunsInVm(harness) ? 'now' : 'yet'}, and this machine has no other sandbox for it; give it srt or docker to offer it`

  return sandbox === 'srt' && !harnessesUnsupportedInDocker.includes(harness)
    ? `${harness} cannot run in srt yet; set the Runner's sandbox to docker or host to offer it`
    : `${harness} cannot run in ${sandbox} yet; set the Runner's sandbox to host to offer it`
}

/** The Harnesses offered in `vm`: Claude Code when `waysInVm` is unspecified (legacy callers), otherwise only those with a way in. */
const vmHarnessesOf = ({ waysInVm }: HerdrRunnerProfile) =>
  DetectedHarnessIds.filter(harness => {
    if (!harnessRunsInVm(harness)) return false

    return waysInVm === undefined ? harness === 'claude' : (waysInVm[harness]?.length ?? 0) > 0
  })

/** The Harnesses this Runner can launch, and why the others are unavailable. */
const launchableHarnesses = (profile: HerdrRunnerProfile) => {
  const { harnesses: detected, agentSandbox, agentsInVm = false } = profile
  // An Environment brings its Harness along, whatever the machine has.
  const inVm = agentsInVm ? vmHarnessesOf(profile) : []

  const refused = detected.harnesses.filter(harness => {
    if (inVm.includes(harness) || agentSandbox === undefined) return false

    return agentSandbox === 'vm' || unsupportedIn[agentSandbox].some(unsupported => unsupported === harness)
  })

  return {
    harnesses: [
      ...inVm.filter(harness => !detected.harnesses.includes(harness)),
      ...detected.harnesses.filter(harness => !refused.includes(harness))
    ],
    unavailable: [
      ...detected.unavailable.filter(({ harness }) => !inVm.some(running => running === harness)),
      ...refused.map(harness => ({ harness, missing: [notOffered(harness, agentSandbox)] }))
    ]
  }
}

const harnessesByRunSandbox = (
  { agents, checks }: NonNullable<HerdrRunnerProfile['runSandboxes']>,
  profile: HerdrRunnerProfile
) => ({
  agents: {
    ...(agents.includes('vm') ? { vm: vmHarnessesOf(profile) } : undefined),
    ...(agents.includes('current')
      ? { current: launchableHarnesses({ ...profile, agentsInVm: false }).harnesses }
      : undefined)
  },
  checks: [...checks]
})

type CredentialRefs = Pick<RepoBinding, 'credentialRefs'>

/** Whether git reaches the repository with the machine's SSH agent alone; also true of one that names no credential. */
const usesOnlySshAgent = ({ credentialRefs }: CredentialRefs) =>
  credentialRefs.every(credential => credential.kind === 'ssh_agent')

const needsSshAgent = ({ credentialRefs }: CredentialRefs) =>
  credentialRefs.some(credential => credential.kind === 'ssh_agent')

export function herdrRunnerCapabilitiesForRepoBinding(
  repoBinding: Pick<RepoBinding, 'id' | 'provider' | 'host' | 'credentialRefs'>,
  input: HerdrRunnerProfile
): RunnerCapabilities {
  const capabilities = herdrRunnerCapabilities(input)
  const throughSshAgent = usesOnlySshAgent(repoBinding) && input.sshAgent === 'ready'

  const authenticated = repoBinding.credentialRefs.every(credential => credential.kind === 'none') || throughSshAgent

  return {
    ...capabilities,
    deliveryTools:
      input.fullAccess === true && repoBinding.provider === 'gitlab'
        ? [{ kind: 'glab', available: true, providerHosts: [repoBinding.host], authenticated }]
        : capabilities.deliveryTools,
    ...(capabilities.repoBindings === undefined
      ? undefined
      : {
          repoBindings: capabilities.repoBindings.map(reported =>
            reported.repoBindingId === repoBinding.id
              ? {
                  ...reported,
                  canPush: input.fullAccess === true && throughSshAgent
                }
              : reported
          )
        })
  }
}

/**
 * What the Runner reports of a RepoBinding it probed: `authenticated` is whether it reached the repository, and its SSH
 * agent, where that is the credential, has not failed since.
 */
const reportedRepoBinding = ({ repoBinding, reachable }: RepositoryReached, sshAgent: SshAgentState | undefined) => ({
  repoBindingId: repoBinding.id,
  provider: repoBinding.provider,
  host: repoBinding.host,
  accessModes: ['managed_clone' as const],
  credentialProviderTypes: [
    ...new Set(
      repoBinding.credentialRefs.flatMap(credential =>
        credential.kind === 'runner_secret' || credential.kind === 'local_env'
          ? [credential.kind === 'runner_secret' ? credential.providerType : ('env' as const)]
          : []
      )
    )
  ],
  authenticated: reachable && !(needsSshAgent(repoBinding) && (sshAgent === 'empty' || sshAgent === 'unreachable'))
})

const reportedDockerBuild = (support: DockerBuildSupport | undefined) => {
  if (support === undefined) return undefined

  return 'unavailable' in support
    ? { dockerBuildUnavailable: support.unavailable }
    : { dockerBuild: { architecture: support.architecture } }
}

export function herdrRunnerCapabilities(input: HerdrRunnerProfile): RunnerCapabilities {
  const bunVersion = process.versions.bun
  const sandboxBackends = (input.sandbox?.backends ?? []).filter(backend => backend !== 'host')
  const unavailable = input.sandbox?.unavailable ?? []
  const { harnesses, unavailable: harnessUnavailable } = launchableHarnesses(input)
  const toollessHarnesses = harnesses.filter(harness => harnessAdapter(harness)?.toolless !== undefined)
  const defaultHarness = runnerDefaultHarness(harnesses, undefined)
  const projectPlatforms = input.projectPlatforms ?? hostProjectPlatforms(sandboxBackends)

  return {
    harnesses: [...harnesses],
    ...(defaultHarness === undefined ? undefined : { defaultHarness }),
    ...(harnessUnavailable.length === 0 ? undefined : { harnessUnavailable }),
    // Antigravity takes its config from `kitman sync` alone.
    configWriters: input.fullAccess
      ? harnesses.flatMap(harness =>
          harness === 'antigravity' ? [] : [harness === 'claude' ? ('claude-code' as const) : harness]
        )
      : [],
    mcpServers: [],
    skillSources: [],
    providerAuthRefs: [],
    executionBackends: ['host'],
    sandboxBackends,
    ...(unavailable.length === 0 ? undefined : { sandboxUnavailable: [...unavailable] }),
    projectPlatforms,
    ...(input.waysInVm === undefined || Object.keys(input.waysInVm).length === 0
      ? undefined
      : { harnessWaysInVm: input.waysInVm }),
    ...(input.harnessKeys === undefined ? undefined : { harnessKeys: input.harnessKeys }),
    ...(input.harnessesInSrt === undefined || !projectPlatforms.includes('macos')
      ? undefined
      : { harnessesInSrt: [...input.harnessesInSrt] }),
    ...(input.sshAgent === undefined ? undefined : { sshAgent: input.sshAgent }),
    nativeExtensions: herdrNativeExtensionIds,
    deliveryTools: [],
    bun: { available: bunVersion !== undefined, ...(bunVersion === undefined ? undefined : { version: bunVersion }) },
    secretProviderTypes: [],
    runs: {
      supported: true,
      stepKinds: harnesses.length === 0 || (input.shared === true && sandboxBackends.length === 0) ? [] : ['agent'],
      executionBackends: ['host'],
      sandboxBackends,
      providerActions: input.fullAccess
        ? { comment: 'allowed', requestChanges: 'allowed', approve: 'allowed', merge: 'allowed', release: 'allowed' }
        : {
            comment: 'disabled',
            requestChanges: 'disabled',
            approve: 'disabled',
            merge: 'disabled',
            release: 'disabled'
          },
      cacheSharingModes: []
    },
    ...(input.reached === undefined || input.reached.length === 0
      ? undefined
      : { repoBindings: input.reached.map(probed => reportedRepoBinding(probed, input.sshAgent)) }),
    resourceLimits: { maxRunSeconds: 86400 },
    measure: true,
    resolve: true,
    releaseBuild: true,
    resolveBesideSlots: true,
    deploy: true,
    deployBesideSlots: true,
    unnamedDeployBesideSlots: true,
    deployUnderMemoryPressure: true,
    deployFromRelease: true,
    deploySecrets: true,
    ...reportedDockerBuild(input.dockerBuild),
    ...(input.runSandboxes === undefined
      ? undefined
      : { runSandboxes: harnessesByRunSandbox(input.runSandboxes, input) }),
    ...(input.acceptedDeploys === undefined ? undefined : { acceptedDeploys: input.acceptedDeploys }),
    versions: true,
    compare: true,
    surfaces: true,
    ...(input.shared !== true && input.agentSandbox === 'host' ? { capture: true } : undefined),
    command: true,
    profile: true,
    profileChange: true,
    isolate: true,
    applyChange: true,
    finishedWork: true,
    toollessMode: true,
    ...(toollessHarnesses.length === 0 ? undefined : { toollessHarnesses })
  }
}

/** What a Runner registers with that runs only deploys, on its machine itself. */
export const deployRunnerCapabilities = () =>
  herdrRunnerCapabilities({
    harnesses: { harnesses: [], unavailable: [] },
    projectPlatforms: deployProjectPlatforms()
  })

export function assertHerdrRunnerCapability(capabilities: RunnerCapabilities): void {
  if (capabilities.runs?.supported !== true) throw new Error('herdr_runner_capability_mismatch')
}
