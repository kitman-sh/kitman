import type { RunnerAppliedSettings, RunnerSettings } from '@kitman/core'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import { type CpuAccounting, externalCpuShare, type HostPressureSample } from './host-pressure'

const gib = 1024 ** 3

/** What is left free of a machine's memory: 2 GiB or a tenth, whichever is more. */
export const memoryKeptFree = (memoryBytes: number) => Math.max(2 * gib, memoryBytes / 10)

const cpuWindowMillis = 60_000

/** The size of the Runner's machine, and how much of it the Runner's container or cgroup lets it have. */
export type RunnerMachineSize = {
  readonly cores: number
  readonly memoryBytes: number
  readonly machineCores: number
  readonly machineMemoryBytes: number
}

/** What processes outside the Runner's slices use, each undefined where the Runner cannot tell them from itself. */
export type OthersUse = {
  readonly memoryBytes: number | undefined
  readonly cores: number | undefined
}

const twoDecimals = (value: number, round: (hundredths: number) => number) =>
  round(Number((value * 100).toFixed(6))) / 100

/**
 * What the Runner is left of the `allowed` part of its `machine` while others use `used`: what a limit on the Runner
 * already leaves them comes first.
 */
const leftBeside = (allowed: number, machine: number, used: number) =>
  allowed - Math.max(0, used - Math.max(0, machine - allowed))

/**
 * What a Runner may use of its machine now. A number applies as it is, up to what the machine or its container has;
 * `auto` leaves room for the machine's other users, and with none it can tell apart, only the memory kept free.
 */
export const runnerRoom = (
  settings: Pick<RunnerSettings, 'memoryGib' | 'cpuCores'>,
  size: RunnerMachineSize,
  others: OthersUse
): Pick<RunnerAppliedSettings, 'memoryGib' | 'cpuCores' | 'othersUse'> => {
  const memoryLeft =
    leftBeside(size.memoryBytes, size.machineMemoryBytes, others.memoryBytes ?? 0) - memoryKeptFree(size.memoryBytes)

  const coresLeft = leftBeside(size.cores, size.machineCores, others.cores ?? 0)

  const upTo = (setting: number | 'auto', all: number, left: number) =>
    setting !== 'auto' && setting <= all
      ? setting
      : twoDecimals(setting === 'auto' ? Math.max(0, left) : all, Math.floor)

  return {
    memoryGib: upTo(settings.memoryGib, size.memoryBytes / gib, memoryLeft / gib),
    cpuCores: upTo(settings.cpuCores, size.cores, coresLeft),
    othersUse: {
      ...(others.memoryBytes === undefined
        ? undefined
        : { memoryGib: twoDecimals(others.memoryBytes / gib, Math.round) }),
      ...(others.cores === undefined ? undefined : { cpuCores: twoDecimals(others.cores, Math.round) })
    }
  }
}

const memoryOthersUse = ({ memory, runnerMemoryBytes }: HostPressureSample) =>
  runnerMemoryBytes === undefined
    ? undefined
    : Math.max(0, memory.totalBytes - memory.availableBytes - runnerMemoryBytes)

export type OthersMeter = {
  /** Reads what others use: memory now, and processor averaged over the last minute, or since the meter was made. */
  readonly measure: Effect.Effect<OthersUse>
}

/** Measures what the machine's other users use; call `measure` at each heartbeat. */
export const makeOthersMeter = (options: {
  readonly readSample: () => HostPressureSample
  readonly machineCores: () => number
}): Effect.Effect<OthersMeter> =>
  Effect.gen(function* () {
    /** Oldest first: the newest reading at least a minute old, and those since. */
    let readings: readonly { readonly at: number; readonly cpu: CpuAccounting }[] = []
    let share: number | undefined

    const measure = Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis
      const sample = options.readSample()
      const { cpu } = sample

      if (cpu === undefined) {
        readings = []
        share = undefined
      } else {
        const reading = { at, cpu }

        // Accounting that went back, as when the slice was recreated, measures nothing: the last share stays.
        if (externalCpuShare(readings.at(-1)?.cpu, cpu) === undefined) readings = [reading]
        else {
          const kept = [...readings, reading]
          const newestOld = kept.findLastIndex(earlier => earlier.at <= at - cpuWindowMillis)

          readings = kept.slice(Math.max(0, newestOld))
          share = externalCpuShare(readings[0]?.cpu, cpu) ?? share
        }
      }

      return {
        memoryBytes: memoryOthersUse(sample),
        cores: share === undefined ? undefined : share * options.machineCores()
      }
    })

    yield* measure

    return { measure }
  })
