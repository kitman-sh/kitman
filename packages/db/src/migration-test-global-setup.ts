import * as Effect from 'effect/Effect'
import * as Schedule from 'effect/Schedule'
// effect/process kills a child when its scope closes; this one has to outlive vitest.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dropTrash, saveLatestTemplate } from './migration-test-support'

/**
 * Saves the latest template first, so no test's timeout covers its build. Drops scratch databases that tests are done
 * with, in a process of its own, for as long as this run goes on and once more after it: a check's Postgres is new and
 * small, and a full suite fills it when its trash waits for a next run (KIT-1664). No test waits for a drop, which waits
 * on a checkpoint of every buffer the suites dirtied (6.1 s right after a full suite). Not at teardown either, where
 * vitest waits for it; what a killed process leaves goes with the next run's.
 */
export const setup = () => {
  // Without bun the trash stays until a run that has it.
  spawn('bun', [fileURLToPath(import.meta.url), String(process.pid)], { detached: true, stdio: 'ignore' })
    .on('error', () => {})
    .unref()

  // A server that cannot build it fails the tests that need it, not the rest of the run.
  return Effect.runPromise(Effect.ignoreCause(saveLatestTemplate))
}

const isRunning = (pid: number) =>
  Effect.sync(() => {
    try {
      return process.kill(pid, 0)
    } catch {
      return false
    }
  })

/** Drops the trash again and again until process `pid` has ended, and then a last time. */
export const dropTrashWhileRunning = (pid: number) => {
  // A server that refuses a connection for now, as when tests hold them all, must not end the later rounds.
  const round = Effect.ignoreCause(dropTrash)

  return round.pipe(
    Effect.andThen(isRunning(pid)),
    Effect.repeat({ schedule: Schedule.spaced('2 seconds'), while: running => running }),
    Effect.andThen(round)
  )
}

if (import.meta.main) await Effect.runPromise(dropTrashWhileRunning(Number(process.argv[2])))
