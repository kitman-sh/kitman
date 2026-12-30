import type { RunnerProblemReport } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import type { PlatformError } from 'effect/PlatformError'
import * as Predicate from 'effect/Predicate'
import type { ChildProcessSpawner } from 'effect/process'
import type * as Duration from 'effect/Duration'
import { runCommand } from './command'
import { type EngineError, EngineUnavailable, type EngineValue, EnvironmentImage, GiB } from './environment/engine'

const kvmPath = '/dev/kvm'

/** Who may open a device: its owner and group by name, and its mode in octal. */
export type DeviceHolder = { readonly owner: string; readonly group: string; readonly mode: string }

/** What opening the KVM device for reading and writing came to. */
export type KvmAccess =
  | { readonly kind: 'open' }
  | { readonly kind: 'missing' }
  | { readonly kind: 'refused'; readonly holder: DeviceHolder | undefined }
  | { readonly kind: 'failed'; readonly reason: string }

export type KvmDevice = { readonly open: Effect.Effect<KvmAccess> }

/** A device node can outlive its driver: without virtualisation, opening it then fails with one of these. */
const noDriver = ['ENODEV', 'ENXIO']

const hasNoDriver = ({ reason: { cause } }: PlatformError) =>
  Predicate.hasProperty(cause, 'code') && Predicate.isString(cause.code) && noDriver.includes(cause.code)

const holderOf = (path: string) =>
  runCommand('stat', ['-c', '%U\n%G\n%a\n%g', path], { timeout: '10 seconds' }).pipe(
    Effect.map((printed): DeviceHolder | undefined => {
      const [owner, name, mode, gid] = printed.trim().split('\n')
      // A container has no name for a group of its host's.
      const group = name === 'UNKNOWN' ? gid : name

      return owner === undefined || group === undefined || mode === undefined
        ? undefined
        : { owner, group, mode: mode.padStart(4, '0') }
    }),
    Effect.orElseSucceed(() => undefined)
  )

export const kvmDeviceAt = (path: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const services = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>()

    const device: KvmDevice = {
      open: Effect.scoped(fs.open(path, { flag: 'r+' })).pipe(
        Effect.as<KvmAccess>({ kind: 'open' }),
        Effect.catchReasons('PlatformError', {
          NotFound: () => Effect.succeed<KvmAccess>({ kind: 'missing' }),
          PermissionDenied: () => Effect.map(holderOf(path), (holder): KvmAccess => ({ kind: 'refused', holder }))
        }),
        Effect.catch(error =>
          Effect.succeed<KvmAccess>(
            hasNoDriver(error) ? { kind: 'missing' } : { kind: 'failed', reason: error.message }
          )
        ),
        Effect.provideContext(services)
      )
    }

    return device
  })

/** This machine's KVM device. */
export const kvmDevice = kvmDeviceAt(kvmPath)

const udevRule =
  'Add a udev rule: `echo \'KERNEL=="kvm", GROUP="kvm", MODE="0660"\' | sudo tee /etc/udev/rules.d/99-kitman-kvm.rules`. Add this user to that group with `sudo usermod -aG kvm "$USER"`, then reboot this machine. chmod and chown do not last: udev sets the device again at every VM start and stop.'

const noKvm = (message: string, fix: string): RunnerProblemReport => ({
  code: 'no_kvm',
  message: message.slice(0, 500),
  fix: fix.slice(0, 500)
})

const heldBy = (holder: DeviceHolder | undefined) =>
  holder === undefined ? '' : ` It belongs to ${holder.owner}:${holder.group} with mode ${holder.mode}.`

/** Whether joining the device's group is enough to open it. */
const groupOpens = (holder: DeviceHolder) =>
  holder.group !== 'root' && (Number.parseInt(holder.mode, 8) & 0o060) === 0o060

/** The Problem `access` is, if any; `hadOpened` when this user could open the device before. */
const accessProblem = (access: KvmAccess, hadOpened: boolean) => {
  switch (access.kind) {
    case 'open':
      return undefined
    case 'missing':
      return noKvm(
        `This machine has no KVM device (${kvmPath}), so it cannot start VMs: its processor has no virtualisation, or it is off in the firmware.`,
        'Turn on virtualisation (Intel VT-x or AMD-V, also called SVM) in the firmware settings, then restart this machine. If it is a VM or a container itself, turn on nested virtualisation or pass the device through on its host.'
      )
    case 'refused':
      if (hadOpened)
        return noKvm(
          `This user could open ${kvmPath} and no longer can: udev sets its owner and mode again whenever a VM starts or stops.${heldBy(access.holder)}`,
          udevRule
        )

      return noKvm(
        `This user may not open ${kvmPath} for reading and writing, so it cannot start VMs.${heldBy(access.holder)}`,
        access.holder !== undefined && groupOpens(access.holder)
          ? `Add this user to its group with \`sudo usermod -aG "${access.holder.group}" "$USER"\`, then reboot this machine, so its services have the group too.`
          : udevRule
      )
    case 'failed':
      return noKvm(
        `${kvmPath} does not open, so this machine cannot start VMs: ${access.reason}`,
        "Look for KVM's error in `sudo dmesg | grep -i kvm`, fix it, then restart this machine."
      )
  }
}

const notStarted = (error: EngineError, engineFix: string) =>
  noKvm(`${kvmPath} opens, but a small VM did not start and stop. ${error.message}`, engineFix)

const within = <A, E, R>(step: string, duration: Duration.Input, effect: Effect.Effect<A, E, R>) =>
  Effect.timeoutOrElse(Effect.interruptible(effect), {
    duration,
    orElse: () => Effect.fail(new EngineUnavailable({ reason: `${step} the test VM took too long` }))
  })

const smallImage = EnvironmentImage.make(
  'mirror.gcr.io/library/alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f'
)

const startAndStopVm = (engine: EngineValue, runnerId: string) =>
  Effect.acquireUseRelease(
    within(
      'creating',
      '90 seconds',
      engine.create({
        runnerId,
        work: { kind: 'other' },
        image: smallImage,
        cpus: 1,
        memory: GiB.make(1)
      })
    ),
    ({ id }) => within('starting', '2 minutes', engine.start(id)),
    ({ id }) => within('stopping', '90 seconds', engine.remove(id))
  )

/** udev handles the event of a VM's stop some time after it, so access is looked at for a while. */
const udevSettles = { every: '250 millis', times: 8 } as const

/** The Problem of an Egress that does not answer `within` so long, if any. */
export type EgressLook = (within: Duration.Input) => Effect.Effect<RunnerProblemReport | undefined>

/**
 * Whether a machine can start VMs, over the life of one process. Joining, `kitman runner doctor` and a Runner's start
 * `check`; each heartbeat only opens the device and looks for Egress.
 */
export const makeVmHost = (
  device: KvmDevice,
  egressProblem: EgressLook,
  /** What gives access to the device, where that is not up to the machine's own user. */
  accessFix?: string
) => {
  let hadOpened = false
  let hasEngine = false
  let unstartable: RunnerProblemReport | undefined

  const openDevice = Effect.map(device.open, access => {
    const problem = accessProblem(access, hadOpened)
    hadOpened ||= access.kind === 'open'

    return problem === undefined || accessFix === undefined ? problem : { ...problem, fix: accessFix }
  })

  const openWhileUdevSettles = Effect.gen(function* () {
    for (let tried = 0; tried < udevSettles.times; tried += 1) {
      const problem = yield* openDevice

      if (problem !== undefined) return problem
      yield* Effect.sleep(udevSettles.every)
    }

    return yield* openDevice
  })

  return {
    /**
     * Opens the device, starts and stops a small VM on `engine`, and opens the device again: udev may take access away
     * at any VM. Without an Engine it only opens the device, and while Egress is down it starts no VM.
     */
    check: (options: {
      readonly usesVm: boolean
      readonly runnerId: string
      readonly engine: EngineValue | undefined
      /** What to do when `engine` does not start the VM. */
      readonly engineFix: string
    }): Effect.Effect<RunnerProblemReport | undefined> =>
      Effect.gen(function* () {
        const { engine, engineFix, runnerId } = options
        unstartable = undefined
        hasEngine = engine !== undefined

        if (!options.usesVm) return undefined
        const before = yield* openDevice

        if (before !== undefined || engine === undefined) return before
        // Both may have just started with the machine.
        const down = yield* egressProblem('15 seconds')

        if (down !== undefined) return down

        const failure = yield* startAndStopVm(engine, runnerId).pipe(
          Effect.as(undefined),
          Effect.catch(error => Effect.succeed(notStarted(error, engineFix)))
        )

        const after = yield* openWhileUdevSettles

        if (after !== undefined || failure === undefined) return after
        const downSince = yield* egressProblem('2 seconds')

        if (downSince !== undefined) return downSince
        unstartable = failure

        return failure
      }),
    /** Access as it is now, else Egress, else the VM that did not start at the last `check`. */
    heartbeat: (usesVm: boolean): Effect.Effect<RunnerProblemReport | undefined> =>
      Effect.gen(function* () {
        if (!usesVm) return undefined

        return (yield* openDevice) ?? (hasEngine ? yield* egressProblem('2 seconds') : undefined) ?? unstartable
      })
  }
}

export type VmHost = ReturnType<typeof makeVmHost>
