import type { PushedImage } from '@kitman/core'
import type { EnvironmentLoss } from '@kitman/core/runner-environment'
import * as Context from 'effect/Context'
import * as Data from 'effect/Data'
import type * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import type * as Stream from 'effect/Stream'
import type { EgressUnavailable } from '../egress/control'
import type { EnvironmentPolicy, EnvironmentSecrets } from '../egress/policy'
import type { RefusedHost } from '../egress/refusal'
import type { EnvironmentSecretRefusal } from '../egress/secret-refusals'

/** How long an operation keeps trying to reach an Engine that does not answer, such as while its service restarts. */
export const engineRetryTime = '60 seconds'

/** Memory in whole GiB: a VM given 3300 to 3328 MiB never boots. */
export const GiB = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1024 })).pipe(Schema.brand('GiB'))

export type GiB = typeof GiB.Type

/**
 * What an Environment is for. `preparation` makes a snapshot or an image, `spare` waits unused for a program, and `other` is work that may have no
 * repository, Run or Work Unit, such as a KVM check.
 */
export const EnvironmentKind = Schema.Literals([
  'agent',
  'check',
  'measure',
  'command',
  'after_merge',
  'program',
  'spare',
  'preparation',
  'other'
])

export type EnvironmentKind = typeof EnvironmentKind.Type

/**
 * What an Environment boots: an image in a registry named by its digest, never by a tag alone, or the absolute path of a
 * `docker save` archive in the Engine's `images` directory.
 */
export const EnvironmentImage = Schema.String.check(
  Schema.isPattern(/^(?:[^\s@/][^\s@]*@sha256:[a-f0-9]{64}|\/.+\.tar)$/u)
).pipe(Schema.brand('EnvironmentImage'))

export type EnvironmentImage = typeof EnvironmentImage.Type

/** The Work Unit an Environment serves, and what for. */
export type EnvironmentWork =
  | {
      readonly kind: Exclude<EnvironmentKind, 'other' | 'preparation' | 'spare'>
      readonly runId: string
      readonly workUnitId: string
      /** `undefined` only for a Run without a repository. */
      readonly repoBindingId: string | undefined
      /** Set on an agent Environment kept idle between Steps of its Run, so a restarted Runner does not treat it as a Step's. */
      readonly idle?: true
    }
  | {
      /** What is prepared may be for a Run's work, or for all of a repository's to come. */
      readonly kind: 'other' | 'preparation'
      readonly runId?: string
      readonly workUnitId?: string
      readonly repoBindingId?: string
    }
  | {
      readonly kind: 'spare'
      readonly runId?: undefined
      readonly workUnitId?: undefined
      readonly repoBindingId?: undefined
    }

/**
 * A directory of this machine that an Environment reads at `target`, read-only by default so nothing in it can change
 * it, not even root. With `writable`, the Environment may write to it too. The pinned Engine starts no VM with more
 * than 7.
 */
export type EnvironmentMount = {
  readonly source: string
  readonly target: EnvironmentPath
  readonly writable?: true
}

/** The hosts an Environment may connect to, through Egress, and those it may not, which win. */
export type EnvironmentNetwork = Pick<EnvironmentPolicy, 'allowed' | 'privateHosts' | 'blocked'>

/** With it an Environment reaches nothing. */
export const noNetwork: EnvironmentNetwork = { allowed: [], blocked: [] }

export type EnvironmentSpec = {
  /** The Runner whose Environment it is. */
  readonly runnerId: string
  readonly work: EnvironmentWork
  /** Its own entrypoint runs when the Environment starts. */
  readonly image: EnvironmentImage
  readonly cpus: number
  readonly memory: GiB
  readonly mounts?: readonly EnvironmentMount[]
  /** It reaches nothing by default. */
  readonly network?: EnvironmentNetwork
  /** Added to the image's environment, for every command. */
  readonly env?: Readonly<Record<string, string>>
}

/** A TCP port forwarded from this machine's loopback (`127.0.0.1` / `::1`) to an Environment. */
export type EnvironmentPort = {
  readonly host: number
  readonly guest: number
}

/** `stopped` is an Environment whose VM ended without being asked to. */
export type EnvironmentState = 'created' | 'running' | 'paused' | 'stopped'

export type Environment = {
  readonly id: string
  readonly runnerId: string
  readonly work: EnvironmentWork
  readonly state: EnvironmentState
  /** The memory its VM is given; left out when the Engine has yet to say. */
  readonly memoryMib?: number
  /** Left out when it has none. */
  readonly mounts?: readonly EnvironmentMount[]
  /** TCP ports forwarded from this machine's loopback to the Environment; left out when it has none. */
  readonly ports?: readonly EnvironmentPort[]
}

/** The labels an Environment must all have; an absent one matches any. */
export type EnvironmentLabels = {
  readonly runnerId?: string
  readonly runId?: string
  readonly workUnitId?: string
  readonly repoBindingId?: string
  readonly kind?: EnvironmentKind
}

export type CommandSpec = {
  readonly command: readonly [string, ...string[]]
  /** Its setup's or check's name, when it runs one. */
  readonly name?: string
  /** The image's working directory by default. */
  readonly cwd?: string
  /** Added to the image's environment, over the Environment's own. */
  readonly env?: Readonly<Record<string, string>>
  /** The user id to run the command as; the image's user by default. */
  readonly user?: string
  /** Any text that tells who finds the command later, through `noted`, what it was. */
  readonly note?: string
}

/** A command in an Environment. Its two ids are enough to follow it, from any process. */
export type Command = {
  readonly environment: string
  readonly id: string
  readonly name?: string
  readonly user?: string
}

export type CommandExit = {
  /** As a shell gives it: 128 and the signal's number for a command a signal ended. */
  readonly exitCode: number
  /** The signal that ended it, such as `SIGKILL`. */
  readonly signal?: string
  /** It failed, and while it ran the kernel ended a process because the whole VM had no memory left. */
  readonly outOfMemory?: true
}

/** A command that was started with a note. */
export type NotedCommand = {
  readonly command: Command
  readonly note: string
  /** How long it ran, or has run so far. */
  readonly ranMillis: number
  /** Left out while it runs. */
  readonly exit?: CommandExit
}

export type CommandEvent = Data.TaggedEnum<{
  Output: {
    /** Stdout and stderr, interleaved as written. */
    readonly bytes: Uint8Array
    /** The offset to follow from to get what comes after `bytes`. */
    readonly next: number
  }
  /** The last event, once everything the command wrote before it ended has been read. */
  Exited: { readonly exit: CommandExit }
}>

export const CommandEvent = Data.taggedEnum<CommandEvent>()

/** How a command ended that was cut off before it could say, as with its VM. */
export const cutOff: CommandExit = { exitCode: 137, signal: 'SIGKILL' }

export type EnvironmentUsage = {
  /** Processor time used since the Environment first started. */
  readonly cpuMillis: number
  /** The part of `cpuMillis` used before the last pause: what a VM that starts anew counts on from. */
  readonly pausedCpuMillis: number
  /** Memory in use now, in MiB. */
  readonly memoryMib: number
}

/** The absolute path of a file in an Environment. */
export type EnvironmentPath = `/${string}`

/** The Engine did not answer for `engineRetryTime`, or took too long over one request. */
export class EngineUnavailable extends Data.TaggedError('EngineUnavailable')<{ readonly reason: string }> {
  override get message() {
    return `The Engine does not answer: ${this.reason}`
  }
}

/**
 * Why an image itself boots no Environment, however often it is tried: `other_platform` is one for another processor or
 * system, and `unusable` one that does not exist, is in no public registry, or whose program does not start.
 */
export type ImageProblem = 'needs_login' | 'other_platform' | 'no_shell' | 'unusable'

/** The Engine answered, but would not or could not do what it was asked. */
export class EngineRefused extends Data.TaggedError('EngineRefused')<{
  readonly operation: string
  readonly reason: string
  /** Set when the Environment's image is at fault. */
  readonly image?: ImageProblem
}> {
  override get message() {
    return `The Engine could not ${this.operation}: ${this.reason}`
  }
}

/** The Environment's VM has ended, or was removed, and what ran in it with it. */
export class EnvironmentLost extends Data.TaggedError('EnvironmentLost')<{ readonly environment: string }> {
  override get message() {
    return `Environment ${this.environment} is gone`
  }
}

export class EnvironmentFileMissing extends Data.TaggedError('EnvironmentFileMissing')<{
  readonly environment: string
  readonly path: string
}> {
  override get message() {
    return `Environment ${this.environment} has no file ${this.path}`
  }
}

/** A file is longer than what reads it would hold; no more than that was read. */
export class EnvironmentFileTooLarge extends Data.TaggedError('EnvironmentFileTooLarge')<{
  readonly path: string
  readonly limit: number
}> {
  override get message() {
    return `${this.path} is over ${this.limit} bytes`
  }
}

export type EngineError = EngineUnavailable | EngineRefused | EnvironmentLost | EgressUnavailable

/**
 * Runs a Runner's Environments, with every connection out of them through its Egress. Every operation is safe to repeat
 * and to run beside another, and waits out a restart of either unless it says otherwise.
 */
export type EngineValue = {
  /** Makes an Environment that has yet to start. It connects to nothing but what its `network` allows. */
  readonly create: (
    spec: EnvironmentSpec
  ) => Effect.Effect<Environment, EngineUnavailable | EngineRefused | EgressUnavailable>
  /** Boots an Environment and returns once it is ready for work: for Kitman's own image, once its Docker answers. */
  readonly start: (environment: string) => Effect.Effect<void, EngineError>
  /**
   * Has the programs of a running Environment, and its Docker's registry client, accept what the authority with
   * `certificate`, in PEM, signed. A program needs `certificateVariables` too when it does not read the system store, and
   * a step of a Docker build the secret `kitman_ca`, which its image's buildx offers from then on.
   * For before any work starts: Docker starts again in one made by `restore`, and its containers run on.
   */
  readonly trust: (environment: string, certificate: string) => Effect.Effect<void, EngineError>
  /** Saves everything running in an Environment and gives its memory and processors back. */
  readonly pause: (environment: string) => Effect.Effect<void, EngineError>
  /** Carries on a paused Environment where it was, with its clock set to now. */
  readonly resume: (environment: string) => Effect.Effect<void, EngineError>
  /** Deletes an Environment and all in it, whatever its state; one already gone is no error. */
  readonly remove: (environment: string) => Effect.Effect<void, EngineUnavailable | EngineRefused>
  /**
   * Saves a running Environment as it is, with its disk, memory and processes, to a file of this machine. It runs on, but
   * `noted` gives none of the commands it had, there or in what is restored.
   */
  readonly save: (environment: string, file: string) => Effect.Effect<void, EngineError>
  /**
   * Makes an Environment that has yet to start from what `save` wrote: once started, it carries on from there, with the
   * same image, size and env. A file that is not whole, or that another Engine or processor saved, is refused.
   */
  readonly restore: (
    file: string,
    spec: Pick<EnvironmentSpec, 'runnerId' | 'work' | 'network'>
  ) => Effect.Effect<Environment, EngineUnavailable | EngineRefused | EgressUnavailable>
  readonly list: (labels: EnvironmentLabels) => Effect.Effect<readonly Environment[], EngineUnavailable | EngineRefused>
  /** Starts a command, which runs on whatever happens to the Engine or this process, and returns once it runs. */
  readonly run: (environment: string, spec: CommandSpec) => Effect.Effect<Command, EngineError>
  /** A command's output from byte `from`, 0 by default, as it is written, then how it exited. */
  readonly follow: (command: Command, options?: { readonly from?: number }) => Stream.Stream<CommandEvent, EngineError>
  /** The commands started with a note, by any process, in the order they started. */
  readonly noted: (environment: string) => Effect.Effect<readonly NotedCommand[], EngineError>
  /** Reads a whole file of at most `limit` bytes, and never holds more of a longer one. */
  readonly readFile: (
    environment: string,
    path: EnvironmentPath,
    limit: number
  ) => Effect.Effect<Uint8Array, EngineError | EnvironmentFileMissing | EnvironmentFileTooLarge>
  /** Writes a whole file, making its directories. */
  readonly writeFile: (
    environment: string,
    path: EnvironmentPath,
    bytes: Uint8Array
  ) => Effect.Effect<void, EngineError>
  readonly sample: (environment: string) => Effect.Effect<EnvironmentUsage, EngineError>
  /** Gives an Environment to another Work Unit: its labels become `work`'s. */
  readonly assign: (environment: string, work: EnvironmentWork) => Effect.Effect<void, EngineError>
  /**
   * Why an Environment's VM ended without being asked to, or `unknown` for one that is not there; undefined while it has
   * not ended.
   */
  readonly lossOf: (
    environment: string
  ) => Effect.Effect<EnvironmentLoss | undefined, EngineUnavailable | EngineRefused>
  /** Holds an Environment to another `network` from its next connection on; its open ones to what that blocks are closed. */
  readonly setNetwork: (environment: string, network: EnvironmentNetwork) => Effect.Effect<void, EngineError>
  /**
   * Replaces an Environment's TCP ports forwarded on this machine's loopback (`127.0.0.1` / `::1`) without changing
   * what the Environment may reach.
   */
  readonly setPorts?: (environment: string, ports: readonly EnvironmentPort[]) => Effect.Effect<void, EngineError>
  /**
   * Has Egress swap these references, and no others, in what an Environment sends, from its next request on. They are
   * the Environment's alone, and end with it. It must `trust` its Runner's certificate first.
   */
  readonly setSecrets: (environment: string, secrets: EnvironmentSecrets) => Effect.Effect<void, EngineError>
  /** What Egress refused an Environment because of a Secret, since its VM started or Egress did. */
  readonly secretRefusals: (environment: string) => Effect.Effect<readonly EnvironmentSecretRefusal[], EngineError>
  /** The images an Environment pushed with a reference of their repository, since its VM started or Egress did. */
  readonly pushedImages: (environment: string) => Effect.Effect<readonly PushedImage[], EngineError>
  /** The hosts Egress refused an Environment since its VM last started or resumed, once each. */
  readonly refusedHosts: (environment: string) => Effect.Effect<readonly RefusedHost[], EngineError>
  /** The version of the Engine that answers. */
  readonly version: Effect.Effect<string, EngineUnavailable | EngineRefused>
  /** Names this run of Egress: every restart, which closes all connections, gives another. It waits for none. */
  readonly egressStart: Effect.Effect<string, EgressUnavailable>
  /** Has Egress forget the policies that a removal left there, such as one made while it was down. It waits for none. */
  readonly forgetLeftPolicies: Effect.Effect<void, EngineUnavailable | EngineRefused | EgressUnavailable>
}

export class Engine extends Context.Service<Engine, EngineValue>()('Engine') {}

/** Whether an Environment has all of `labels`. */
export const hasLabels = ({ runnerId, work }: Environment, labels: EnvironmentLabels) =>
  (labels.runnerId === undefined || labels.runnerId === runnerId) &&
  (labels.runId === undefined || labels.runId === work.runId) &&
  (labels.workUnitId === undefined || labels.workUnitId === work.workUnitId) &&
  (labels.repoBindingId === undefined || labels.repoBindingId === work.repoBindingId) &&
  (labels.kind === undefined || labels.kind === work.kind)
