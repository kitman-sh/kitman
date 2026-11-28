import * as Effect from 'effect/Effect'
// effect/process kills a child when its scope closes; this one has to outlive vitest.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dropTrash } from './migration-test-support'

/**
 * Drops the last run's scratch databases in a process of its own, which outlives this one: each drop waits on a
 * checkpoint of every buffer the last run dirtied (6.1 s right after a full suite), and no test needs the trash gone.
 * Not at teardown either, where vitest waits for it; a killed run's trash goes with the next run's start.
 */
export const setup = () => {
  // Without bun the trash stays until a run that has it.
  spawn('bun', [fileURLToPath(import.meta.url)], { detached: true, stdio: 'ignore' })
    .on('error', () => {})
    .unref()
}

if (import.meta.main) await Effect.runPromise(dropTrash)
