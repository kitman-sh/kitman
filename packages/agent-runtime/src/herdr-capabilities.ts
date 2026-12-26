import {
  type AcceptedDeploy,
  runnerDefaultHarness,
  type ProjectPlatform,
  type RepoBinding,
  type RunnerCapabilities,
  type RunnerExecutionBackend
} from '@kitman/core'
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
  /** What the host enforces; without it, only `host`. */
  readonly sandbox?: SandboxHost
  /** A shared Runner takes agent Steps only where it can sandbox them. */
  readonly shared?: boolean
  readonly agentSandbox?: RunnerExecutionBackend
  /** The platforms whose projects it runs; what its host runs by default. */
  readonly projectPlatforms?: readonly ProjectPlatform[]
  /** The Harnesses that start in srt, which it reports when it runs macOS projects. */
  readonly harnessesInSrt?: readonly string[]
  /** The deploys its machine accepts. */
  readonly acceptedDeploys?: readonly AcceptedDeploy[]
}

const unsupportedIn = { host: [], srt: harnessesUnsupportedInSrt, docker: harnessesUnsupportedInDocker, vm: [] }

/** The detected Harnesses this Runner can launch, and why the others are unavailable. */
const launchableHarnesses = (input: HerdrRunnerProfile) => {
  const unsupported = input.agentSandbox === undefined ? [] : unsupportedIn[input.agentSandbox]

  const refused = input.harnesses.harnesses.filter(harness => unsupported.includes(harness))

  return {
    harnesses: input.harnesses.harnesses.filter(harness => !refused.includes(harness)),
    unavailable: [
      ...input.harnesses.unavailable,
      ...refused.map(harness => ({
        harness,
        missing: [
          input.agentSandbox === 'srt' && !harnessesUnsupportedInDocker.includes(harness)
            ? `${harness} cannot run in srt yet; set the Runner's sandbox to docker or host to offer it`
            : `${harness} cannot run in ${input.agentSandbox} yet; set the Runner's sandbox to host to offer it`
        ]
      }))
    ]
  }
}

export function herdrRunnerCapabilitiesForRepoBinding(
  repoBinding: Pick<RepoBinding, 'id' | 'provider' | 'host' | 'credentialRefs'>,
  input: HerdrRunnerProfile & {
    /** Whether an SSH agent socket is available to authenticate ssh_agent credentials. */
    readonly sshAgentAvailable?: boolean
  }
): RunnerCapabilities {
  const capabilities = herdrRunnerCapabilities(input)
  const sshAgentAvailable = input.sshAgentAvailable === true

  const authenticated =
    repoBinding.credentialRefs.every(credential => credential.kind === 'none') ||
    (repoBinding.credentialRefs.every(credential => credential.kind === 'ssh_agent') && sshAgentAvailable)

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
                  canPush:
                    input.fullAccess === true &&
                    repoBinding.credentialRefs.every(credential => credential.kind === 'ssh_agent') &&
                    sshAgentAvailable
                }
              : reported
          )
        })
  }
}

/** What the Runner reports of a RepoBinding it probed: `authenticated` is whether it reached the repository. */
const reportedRepoBinding = ({ repoBinding, reachable }: RepositoryReached) => ({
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
  authenticated: reachable
})

export function herdrRunnerCapabilities(input: HerdrRunnerProfile): RunnerCapabilities {
  const bunVersion = process.versions.bun
  const sandboxBackends = (input.sandbox?.backends ?? []).filter(backend => backend !== 'host')
  const unavailable = input.sandbox?.unavailable ?? []
  const { harnesses, unavailable: harnessUnavailable } = launchableHarnesses(input)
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
    ...(input.harnessesInSrt === undefined || !projectPlatforms.includes('macos')
      ? undefined
      : { harnessesInSrt: [...input.harnessesInSrt] }),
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
      : { repoBindings: input.reached.map(reportedRepoBinding) }),
    resourceLimits: { maxRunSeconds: 86400 },
    measure: true,
    resolve: true,
    resolveBesideSlots: true,
    deploy: true,
    deployBesideSlots: true,
    deployFromRelease: true,
    deploySecrets: true,
    ...(input.acceptedDeploys === undefined ? undefined : { acceptedDeploys: input.acceptedDeploys }),
    versions: true,
    compare: true,
    surfaces: true,
    ...(input.shared !== true && input.agentSandbox === 'host' ? { capture: true } : undefined),
    command: true,
    profile: true,
    isolate: true,
    applyChange: true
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
