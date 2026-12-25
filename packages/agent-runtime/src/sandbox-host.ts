import type { ProjectPlatform, RunnerExecutionBackend, RunnerSandboxUnavailable } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { ChildProcessSpawner } from 'effect/process'
import { runCommand } from './command'

/** Whether a command exits 0. */
export type HostProbe = (command: string, args: readonly string[]) => Effect.Effect<boolean>

export type SandboxHost = {
  /** What this host enforces, `host` included. */
  readonly backends: readonly RunnerExecutionBackend[]
  /** Each SandboxBackend it does not enforce, and what is missing. */
  readonly unavailable: readonly RunnerSandboxUnavailable[]
}

const installed = (probe: HostProbe, command: string, label: string) =>
  Effect.map(probe('sh', ['-c', `command -v ${command}`]), found => (found ? [] : [`${label} is not installed`]))

/** What srt needs that this host lacks: bubblewrap, socat, ripgrep and user namespaces on Linux; Seatbelt on macOS. */
export const srtMissing = (probe: HostProbe, platform: NodeJS.Platform) =>
  Effect.gen(function* () {
    if (platform === 'darwin')
      return [
        ...(yield* installed(probe, 'sandbox-exec', 'Seatbelt (sandbox-exec)')),
        ...(yield* installed(probe, 'rg', 'ripgrep (rg)'))
      ]

    if (platform !== 'linux') return [`srt does not run on ${platform}`]

    const tools = [
      ...(yield* installed(probe, 'bwrap', 'bubblewrap (bwrap)')),
      ...(yield* installed(probe, 'socat', 'socat')),
      ...(yield* installed(probe, 'rg', 'ripgrep (rg)'))
    ]

    if (tools.some(missing => missing.startsWith('bubblewrap'))) return tools

    const namespaces = yield* probe('bwrap', ['--unshare-user', '--ro-bind', '/', '/', 'true'])

    return namespaces
      ? tools
      : [
          ...tools,
          'unprivileged user namespaces are not allowed (on Ubuntu: sysctl kernel.apparmor_restrict_unprivileged_userns=0)'
        ]
  })

/** What docker needs that this Runner lacks: a reachable daemon and a Docker image in its settings, pinned by digest. */
export const dockerMissing = (probe: HostProbe, image: string | undefined) =>
  Effect.map(probe('docker', ['info']), reachable => [
    ...(reachable ? [] : ['the docker daemon is not reachable']),
    ...(image === undefined
      ? ['its settings name no Docker image']
      : /@sha256:[a-f0-9]{64}$/.test(image)
        ? []
        : ['its Docker image is not pinned by digest (image@sha256:...)'])
  ])

/** The SandboxBackends this host can enforce, and why it cannot enforce the others. */
export const probeSandboxHost = (
  probe: HostProbe,
  platform: NodeJS.Platform = process.platform,
  options: { readonly dockerImage?: string } = {}
) =>
  Effect.gen(function* () {
    const srt = yield* srtMissing(probe, platform)
    const docker = yield* dockerMissing(probe, options.dockerImage)

    return {
      backends: [
        'host',
        ...(srt.length === 0 ? ['srt' as const] : []),
        ...(docker.length === 0 ? ['docker' as const] : [])
      ],
      unavailable: [
        ...(srt.length === 0 ? [] : [{ backend: 'srt' as const, missing: srt }]),
        ...(docker.length === 0 ? [] : [{ backend: 'docker' as const, missing: docker }])
      ]
    } satisfies SandboxHost
  })

/** The platforms whose projects a Runner on this host runs: a macOS project needs a Mac that has `srt`. */
export const hostProjectPlatforms = (
  backends: readonly RunnerExecutionBackend[],
  platform: NodeJS.Platform = process.platform
): readonly ProjectPlatform[] => (platform === 'darwin' && backends.includes('srt') ? ['macos', 'linux'] : ['linux'])

/** The host's platforms, without macOS while none of the Runner's Harnesses starts in `srt`. */
export const runnerProjectPlatforms = (
  backends: readonly RunnerExecutionBackend[],
  harnessesInSrt: readonly string[],
  platform?: NodeJS.Platform
) => hostProjectPlatforms(backends, platform).filter(project => project !== 'macos' || harnessesInSrt.length > 0)

/** Whether a project's work runs in `srt` on this host whatever its settings say, as a macOS project's does on a Mac. */
export const alwaysInSrt = (
  projectPlatform: ProjectPlatform | undefined,
  platform: NodeJS.Platform = process.platform
) => platform === 'darwin' && projectPlatform === 'macos'

/** Where an agent Step runs: as its project needs, else as its Agent requires, else as the Runner is set. */
export const stepSandbox = (
  work: { readonly projectPlatform?: ProjectPlatform; readonly sandbox?: 'docker' },
  setting: RunnerExecutionBackend,
  platform?: NodeJS.Platform
): RunnerExecutionBackend => (alwaysInSrt(work.projectPlatform, platform) ? 'srt' : (work.sandbox ?? setting))

/** Probes by running the command on this host. */
export const commandHostProbe = Effect.map(
  ChildProcessSpawner.ChildProcessSpawner,
  (spawner): HostProbe =>
    (command, args) =>
      runCommand(command, args, { timeout: '10 seconds' }).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
      )
)
