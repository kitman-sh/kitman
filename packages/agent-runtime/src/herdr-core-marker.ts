import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schedule from 'effect/Schedule'
import { runCommand } from './command'

const systemctl = (...args: readonly string[]) =>
  runCommand('systemctl', ['--user', ...args], { timeout: '30 seconds' })

/** 64-bit FNV-1a, in hexadecimal. */
const fnv1a = (text: string) =>
  new TextEncoder()
    .encode(text)
    .reduce((hash, byte) => BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n), 0xcbf29ce484222325n)
    .toString(16)
    .padStart(16, '0')

/** Where herdr-core keeps the state of `session` under the `XDG_STATE_HOME` its server has. */
export const herdrCoreStateDirectory = (stateHome: string, session: string) =>
  `${stateHome.replace(/\/+$/u, '')}/herdr-core/${session}`

/**
 * The systemd unit herdr-core orders the server and the terminal holder of `stateDirectory` by when the machine shuts
 * down. It outlives both, and herdr-core 0.1.23 never removes it.
 */
export const herdrCoreMarker = (stateDirectory: string) => `hc-shutdown-${fnv1a(stateDirectory)}.service`

/** The markers of the servers of `session` that run now, whatever state directory each has. */
export const runningHerdrCoreMarkers = (session: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const servers = yield* systemctl('show', 'hc-serve-*.service', '--property=MainPID,After')

    const markers = yield* Effect.forEach(servers.split('\n\n'), server =>
      Effect.gen(function* () {
        const pid = /^MainPID=(\d+)$/mu.exec(server)?.[1]
        const environment = yield* fs.readFileString(`/proc/${pid}/environ`)

        return environment.split('\0').includes(`HC_SESSION=${session}`)
          ? (server.match(/hc-shutdown-\w+\.service/gu) ?? [])
          : []
      }).pipe(Effect.orElseSucceed(() => []))
    )

    return markers.flat()
  }).pipe(Effect.orElseSucceed((): readonly string[] => []))

/**
 * Removes `marker` once no server or terminal holder has it, for which a stopped one gets 10 seconds. Whether it is
 * gone; it is where systemd does not run.
 */
export const removeHerdrCoreMarker = (marker: string) =>
  Effect.gen(function* () {
    const state = yield* systemctl('show', marker, '--property=ActiveState,Before,After').pipe(
      Effect.repeat({
        schedule: Schedule.spaced('100 millis'),
        times: 100,
        until: shown => !/hc-(?:serve|hold)-/u.test(shown)
      }),
      Effect.orElseSucceed(() => 'ActiveState=inactive')
    )

    if (/^ActiveState=inactive$/mu.test(state)) return true
    if (/hc-(?:serve|hold)-/u.test(state)) return false

    return yield* systemctl('stop', marker).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false)
    )
  })
