import type { AgentSandboxPolicy } from '@kitman/core'
import type { ResourcePool } from '@kitman/core/resource-class'
import * as Data from 'effect/Data'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { ChildProcessSpawner } from 'effect/process'
import { certificateVariables } from './certificate-trust'
import { runCommand, runProcess, type CpuTime, type OutputSink, type ProcessResult, type StallWatch } from './command'
import { dockerContainerCpuTime } from './check-stall'
import { runnerAddresses } from './docker-secret-proxy'
import { helperScriptPath } from './helper-scripts'
import { egressProxyArguments } from './egress-proxy'
import { cpuSharesArgs } from './resource-budget'
import { type CgroupParent, cgroupParentArgs } from './runner-slice'
import { srtCacheEnvironment } from './srt-sandbox'

export const RunnerLabel = 'kitman.runner'

export const StepAttemptLabel = 'kitman.step-attempt'

/** Bun 1.4.4 on Alpine, which runs the egress proxy. */
export const EgressProxyImage = 'oven/bun@sha256:4cf82f5686b196504fe119db3fcd9185b191f82ece82c40680e597228ec6070a'

const egressProxyAddress = 'http://kitman-egress:3128'

const relayedSocket = '/kitman/proxy.sock'

const trustBundle = '/kitman/trust.pem'

const verificationQueueDirectory = '/kitman/verify'

export const dockerVerificationQueueSocketName = 'queue.sock'

/** Where an agent's container finds the socket serving the Runner's verification queue. */
export const dockerVerificationQueueSocket = `${verificationQueueDirectory}/${dockerVerificationQueueSocketName}`

export class ContainerError extends Data.TaggedError('ContainerError')<{ readonly message: string }> {}

/** The egress container could not connect to the Runner's secret proxy through its mounted socket. */
export class SecretProxyUnreachable extends Data.TaggedError('SecretProxyUnreachable')<{ readonly output: string }> {}

export type ContainerLabel = readonly [key: string, value: string]

export type ContainerRun = {
  readonly name: string
  readonly image: string
  readonly labels: readonly ContainerLabel[]
  /** The bridge network when absent. */
  readonly network?: string
  /** The resource pool whose share of a contended CPU it gets; Docker's default when absent. */
  readonly pool?: ResourcePool
  /** The container's name on `network`. */
  readonly alias?: string
  readonly user?: string
  readonly mounts: readonly { readonly source: string; readonly target: string; readonly readOnly?: boolean }[]
  readonly workdir?: string
  /** Visible on the host's process list: nothing secret. */
  readonly env: Readonly<Record<string, string>>
  readonly command: readonly string[]
}

/** Starts and removes the containers and networks around agent StepAttempts. */
/** A network with no route out, on which the host has no address either: an internal one still gives it the gateway's. */
export const internalNetworkArgs = ['--internal', '--opt', 'com.docker.network.bridge.inhibit_ipv4=true'] as const

export interface ContainerRunner {
  /** A network that reaches neither the outside nor the host. */
  readonly createInternalNetwork: (input: {
    readonly name: string
    readonly labels: readonly ContainerLabel[]
  }) => Effect.Effect<void, ContainerError>
  readonly run: (input: ContainerRun) => Effect.Effect<void, ContainerError>
  /** Runs `command` in a running container; `env` names variables of this process to pass in by name. */
  readonly exec: (input: {
    readonly container: string
    readonly workdir: string
    readonly env: Readonly<Record<string, string>>
    readonly command: readonly string[]
    readonly stdin?: string
    readonly timeout: Duration.Input
    readonly onOutput?: OutputSink
    readonly stall?: StallWatch
  }) => Effect.Effect<ProcessResult, ContainerError>
  /** The CPU time a running container's processes have used; `undefined` when it cannot be read. */
  readonly cpuTime: (container: string) => CpuTime
  readonly connect: (input: {
    readonly network: string
    readonly container: string
    readonly alias: string
  }) => Effect.Effect<void, ContainerError>
  readonly disconnect: (input: { readonly network: string; readonly container: string }) => Effect.Effect<void>
  /** Removes every container, then every network, carrying `label`. */
  readonly removeLabelled: (label: ContainerLabel) => Effect.Effect<void>
}

// A container's first run on a Runner pulls its image, a transfer as long as the image is large.
const imagePull = { timeout: '30 minutes' } as const

/** The docker CLI on this host, which runs each container in `cgroupParent`. */
export const dockerContainerRunnerIn = (options: { readonly cgroupParent?: CgroupParent }) =>
  Effect.map(ChildProcessSpawner.ChildProcessSpawner, (spawner): ContainerRunner => {
    const docker = (args: readonly string[], options: { readonly timeout?: Duration.Input } = {}) =>
      runCommand('docker', args, options).pipe(
        Effect.mapError(error => new ContainerError({ message: error.message })),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
      )

    const labelArgs = (labels: readonly ContainerLabel[]) =>
      labels.flatMap(([key, value]) => ['--label', `${key}=${value}`])

    const ids = (output: string) => output.split('\n').filter(id => id.trim().length > 0)

    return {
      createInternalNetwork: input =>
        Effect.asVoid(docker(['network', 'create', ...internalNetworkArgs, ...labelArgs(input.labels), input.name])),
      run: input =>
        Effect.flatMap(options.cgroupParent ?? Effect.undefined, cgroupParent =>
          docker(
            [
              'run',
              '--detach',
              ...cgroupParentArgs(cgroupParent),
              ...cpuSharesArgs(input.pool),
              '--name',
              input.name,
              ...labelArgs(input.labels),
              ...(input.network === undefined ? [] : ['--network', input.network]),
              ...(input.alias === undefined ? [] : ['--network-alias', input.alias]),
              ...(input.user === undefined ? [] : ['--user', input.user]),
              ...input.mounts.flatMap(mount => [
                '--volume',
                `${mount.source}:${mount.target}${mount.readOnly === true ? ':ro' : ''}`
              ]),
              ...(input.workdir === undefined ? [] : ['--workdir', input.workdir]),
              ...Object.entries(input.env).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
              input.image,
              ...input.command
            ],
            imagePull
          ).pipe(Effect.asVoid)
        ),
      exec: input =>
        runProcess(
          [
            'docker',
            'exec',
            ...(input.stdin === undefined ? [] : ['--interactive']),
            '--workdir',
            input.workdir,
            ...Object.keys(input.env).flatMap(name => ['--env', name]),
            input.container,
            ...input.command
          ],
          {
            env: input.env,
            timeout: input.timeout,
            ...(input.stdin === undefined ? undefined : { stdin: input.stdin }),
            ...(input.onOutput === undefined ? undefined : { onOutput: input.onOutput }),
            ...(input.stall === undefined ? undefined : { stall: input.stall })
          }
        ).pipe(
          Effect.mapError(error => new ContainerError({ message: error.message })),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
        ),
      cpuTime: container =>
        dockerContainerCpuTime(container).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
      connect: input =>
        Effect.asVoid(docker(['network', 'connect', '--alias', input.alias, input.network, input.container])),
      disconnect: input => Effect.ignore(docker(['network', 'disconnect', '--force', input.network, input.container])),
      removeLabelled: ([key, value]) =>
        Effect.gen(function* () {
          const filter = ['--filter', `label=${key}=${value}`]
          const containers = ids(yield* docker(['ps', '--all', '--quiet', ...filter]))

          if (containers.length > 0) yield* docker(['rm', '--force', '--volumes', ...containers])

          const networks = ids(yield* docker(['network', 'ls', '--quiet', ...filter]))

          if (networks.length > 0) yield* docker(['network', 'rm', ...networks])
        }).pipe(Effect.catch(error => Effect.logWarning('runner_container_removal_failed', error.message)))
    }
  })

/** The docker CLI on this host. */
export const dockerContainerRunner = dockerContainerRunnerIn({})

export type DockerService = { readonly container: string; readonly alias: string }

/** What a Runner's docker SandboxBackend runs agents with. */
export type DockerSandbox = {
  readonly containers: ContainerRunner
  /** The Runner's Docker image setting, pinned by digest. */
  readonly image: string
  readonly proxyImage?: string
  /** The host user the agent runs as, so the workspace's files stay its own. */
  readonly user?: string
}

/** The attempt's home directory in its container. */
export const dockerHome = (configDir: string) => `${configDir}/home`

const dockerName = (id: string) => id.replaceAll(/[^a-zA-Z0-9_.-]/g, '-')

/** The container a StepAttempt's agent runs in. */
export const agentContainerName = (attemptId: string) => `kitman-agent-${dockerName(attemptId)}`

/**
 * A running container for the StepAttempt, removed with the scope. It leaves its network only through the egress proxy,
 * an open network too, which does not open the Runner's own machine.
 */
export const startDockerSandbox = (input: {
  readonly docker: DockerSandbox
  readonly runnerId: string
  readonly attemptId: string
  readonly policy: AgentSandboxPolicy
  readonly pool?: ResourcePool
  readonly workspace: string
  readonly configDir: string
  readonly readOnlyPaths?: readonly string[]
  /** Running containers the agent reaches by `alias` on its network while it lasts. */
  readonly services?: readonly DockerService[]
  /**
   * The Runner's TLS-terminating proxy, which swaps the Step's Secret references: the egress container only relays to
   * its socket, even on an open network, and the agent trusts its CA.
   */
  readonly secretProxy?: { readonly socket: string; readonly trustBundle: string }
  /** The directory holding the socket that serves the Runner's verification queue. */
  readonly verificationQueueSocketDir?: string
}) =>
  Effect.gen(function* () {
    const { containers } = input.docker
    const fs = yield* FileSystem.FileSystem
    const id = dockerName(input.attemptId)

    const labels: readonly ContainerLabel[] = [
      [RunnerLabel, input.runnerId],
      [StepAttemptLabel, input.attemptId]
    ]

    const agent = agentContainerName(input.attemptId)
    const { secretProxy } = input

    const { blockedHosts, network: reached } = input.policy
    const network = `kitman-agent-net-${id}`

    yield* Effect.acquireRelease(Effect.void, () => containers.removeLabelled([StepAttemptLabel, input.attemptId]))

    const proxy = `kitman-egress-${id}`

    const script = {
      source: yield* helperScriptPath('egress-proxy.ts'),
      target: '/kitman/egress-proxy.ts',
      readOnly: true
    }

    yield* containers.createInternalNetwork({ name: network, labels })

    const image = input.docker.proxyImage ?? EgressProxyImage

    if (secretProxy === undefined) {
      yield* containers.run({
        name: proxy,
        image,
        labels,
        mounts: [script],
        env: {},
        command: [
          'bun',
          script.target,
          ...egressProxyArguments(
            reached === 'open'
              ? {
                  hosts: reached,
                  blocked: blockedHosts,
                  runner: { addresses: runnerAddresses(), except: input.policy.runnerHosts ?? [] }
                }
              : { hosts: reached.hosts, blocked: blockedHosts }
          )
        ]
      })
      yield* containers.connect({ network, container: proxy, alias: 'kitman-egress' })
    } else {
      // On the internal network alone: only this attempt's containers reach the proxy that holds its Secrets.
      yield* containers.run({
        name: proxy,
        image,
        labels,
        network,
        alias: 'kitman-egress',
        mounts: [script, { source: secretProxy.socket, target: relayedSocket }],
        env: {},
        command: ['bun', script.target, '--relay', relayedSocket]
      })

      const probe = yield* containers.exec({
        container: proxy,
        workdir: '/',
        env: {},
        command: ['bun', script.target, '--probe', relayedSocket],
        timeout: '1 minute'
      })

      if (probe.exitCode !== 0) return yield* new SecretProxyUnreachable({ output: probe.output })
    }

    for (const service of input.services ?? [])
      yield* Effect.acquireRelease(containers.connect({ network, ...service }), () =>
        containers.disconnect({ network, container: service.container })
      )

    yield* containers.run({
      name: agent,
      image: input.docker.image,
      labels,
      ...(input.pool === undefined ? undefined : { pool: input.pool }),
      network,
      ...(input.docker.user === undefined ? undefined : { user: input.docker.user }),
      mounts: [
        ...input.policy.writablePaths.map(writable => ({ source: writable, target: writable })),
        ...(input.readOnlyPaths ?? []).map(readable => ({ source: readable, target: readable, readOnly: true })),
        ...(secretProxy === undefined
          ? []
          : [{ source: secretProxy.trustBundle, target: trustBundle, readOnly: true }]),
        ...(input.verificationQueueSocketDir === undefined
          ? []
          : [{ source: input.verificationQueueSocketDir, target: verificationQueueDirectory }])
      ],
      workdir: input.workspace,
      env: {
        HOME: dockerHome(input.configDir),
        ...srtCacheEnvironment(`${input.configDir}/cache`),
        HTTPS_PROXY: egressProxyAddress,
        HTTP_PROXY: egressProxyAddress,
        https_proxy: egressProxyAddress,
        http_proxy: egressProxyAddress,
        NO_PROXY: 'localhost,127.0.0.1',
        no_proxy: 'localhost,127.0.0.1',
        ...(secretProxy === undefined ? undefined : certificateVariables(trustBundle))
      },
      command: ['sleep', 'infinity']
    })

    yield* fs.makeDirectory(dockerHome(input.configDir), { recursive: true })

    return { container: agent }
  })

/** `argv` run in the StepAttempt's container; `env` reaches it by name, so no value lands on a command line. */
export const dockerExecArgv = (input: {
  readonly container: string
  readonly workspace: string
  readonly env: Readonly<Record<string, string>>
  readonly argv: readonly string[]
}) => [
  'docker',
  'exec',
  '-it',
  '-w',
  input.workspace,
  ...['TERM', ...Object.keys(input.env)].flatMap(name => ['-e', name]),
  input.container,
  ...input.argv
]

/** Removes the containers and networks a Runner left behind when it last stopped. */
export const removeRunnerContainers = (containers: ContainerRunner, runnerId: string) =>
  containers.removeLabelled([RunnerLabel, runnerId])
