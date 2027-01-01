import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import { runCommand } from '@kitman/agent-runtime/command'
import { runnerSliceName } from '@kitman/agent-runtime/runner-slice'
import { shutdownMarkersOfPid, stopUnreferencedShutdownMarkers } from '@kitman/agent-runtime/step-herdr-core'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'

const Status = Schema.fromJsonString(Schema.Struct({ pid: Schema.Int, live: Schema.Int, finished: Schema.Int }))

const systemctlUser = (...args: readonly string[]) =>
  runCommand('/usr/bin/systemctl', ['--user', ...args], { timeout: '10 seconds' })

/** Quotes one argument for systemd's `ExecStopPost=:-...` line (no env expansion, no `%` specifiers). */
export const quoteExecStopArg = (word: string) => `"${word.replaceAll('%', '%%').replace(/["\\]/gu, String.raw`\$&`)}"`

const siblingUnitNames = (runnerId: string) => [
  `kitman-engine-${runnerId}.service`,
  `kitman-egress-${runnerId}.service`,
  `kitman-runner-${runnerId}.service`
]

const isUnpopulated = (events: string) => /(?:^|\n)populated 0(?:\n|$)/u.test(events)

/**
 * Stops `runnerSliceName(runnerId)` only when no sibling Engine, Egress or Runner unit is active or activating and
 * its cgroup subtree holds no live processes (`populated 0`). Fails safe whenever systemd or cgroup state cannot be
 * read.
 */
export const stopSliceIfEmpty = (runnerId: string) =>
  process.platform !== 'linux'
    ? Effect.void
    : Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const slice = runnerSliceName(runnerId)
        const siblings = siblingUnitNames(runnerId)

        const statesOf = Effect.map(systemctlUser('show', ...siblings, '--property=ActiveState', '--value'), out =>
          out
            .trim()
            .split('\n')
            .map(state => state.trim())
        )

        // If a sibling is still shutting down (e.g. both engine and egress killed together), wait briefly for it.
        const states = yield* statesOf.pipe(
          Effect.repeat({
            schedule: Schedule.spaced('100 millis'),
            times: 50,
            until: found => !found.includes('deactivating')
          })
        )

        if (states.some(state => state === 'active' || state === 'activating' || state === 'deactivating')) return

        const cgroup = (yield* systemctlUser('show', slice, '--property=ControlGroup', '--value')).trim()

        if (cgroup !== '') {
          const eventsPath = `/sys/fs/cgroup${cgroup}/cgroup.events`

          if (yield* fs.exists(eventsPath)) {
            const events = yield* fs.readFileString(eventsPath)

            if (!isUnpopulated(events)) return
          }
        }

        const activeState = (yield* systemctlUser('show', slice, '--property=ActiveState', '--value')).trim()

        if (activeState === 'inactive') return
        yield* systemctlUser('stop', slice)
      }).pipe(Effect.ignore)

/**
 * Stops an isolated test herdr-core session and its `hc-shutdown-*.service` marker, then removes its state directory.
 * Never stops a session that still has terminals (`live + finished > 0`), and never starts a stopped server.
 */
const stopTestHerdrCore = (session: string, stateDir: string, socketPath: string, herdrCoreBin: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    if (yield* fs.exists(socketPath)) {
      const stateHome = path.dirname(path.dirname(stateDir))
      const env = { HC_SESSION: session, HC_SOCKET: '', XDG_STATE_HOME: stateHome }
      const raw = yield* runCommand(herdrCoreBin, ['server', 'status', '--json'], { env, timeout: '10 seconds' })
      const status = yield* Schema.decodeEffect(Status)(raw)

      if (status.live + status.finished > 0) return

      const shutdown = yield* shutdownMarkersOfPid(status.pid)

      yield* runCommand(herdrCoreBin, ['server', 'stop'], { env, timeout: '10 seconds' }).pipe(
        Effect.ensuring(
          shutdown === undefined
            ? Effect.void
            : stopUnreferencedShutdownMarkers(shutdown.markers, { waitForServeUnit: shutdown.serveUnit })
        )
      )
    }

    yield* fs.remove(stateDir, { recursive: true, force: true })
  }).pipe(Effect.ignore)

const main = Effect.gen(function* () {
  const [command, first, second, third, fourth] = process.argv.slice(2)

  if (command === 'slice' && first !== undefined) {
    yield* stopSliceIfEmpty(first)

    return
  }

  if (command === 'herdr-core' && first !== undefined && second !== undefined && third !== undefined)
    yield* stopTestHerdrCore(first, second, third, fourth ?? 'herdr-core')
}).pipe(Effect.provide(BunServices.layer))

if (import.meta.main) BunRuntime.runMain(main)
