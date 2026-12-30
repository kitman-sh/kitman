import { describe, expect, it } from '@effect/vitest'
import { runnerSliceName } from '@kitman/agent-runtime/runner-slice'
import { unixSocketsAllowed } from '@kitman/agent-runtime/unix-sockets.test-support'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as PlatformError from 'effect/PlatformError'
import { readAuthStore, sessionForApi, storeSession } from './auth'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { ServiceManager } from './init'
import { apiUrl, fakeKitman, servicesOf } from './pairing.test-support'
import { removalNote } from './removal-note'
import { RunnerWork } from './runner-work'
import {
  cliTest,
  exists,
  failureMessage,
  fakeServiceManager,
  logged,
  makeDir,
  readText,
  withFetch,
  writeText
} from './test-support'
import { env, everythingIn, joined, startVm, person, claudeLogin } from './runner-removal.test-support'

describe.skipIf(!unixSocketsAllowed || process.platform !== 'linux')('kitman runner remove', () => {
  it.live('leaves nothing of the Runner on the machine, and lists what it deleted', () =>
    cliTest(
      home =>
        Effect.gen(function* () {
          const { api, services, kitman, runner1, expectNothingLeft, dataDir } = yield* joined(home)

          yield* kitman(['runner', 'remove'])

          yield* expectNothingLeft
          expect(api.runners).toEqual([])
          expect(services.calls).toContain(`systemctl --user stop ${runnerSliceName(runner1)}`)

          const output = yield* logged

          for (const unit of servicesOf(runner1)) {
            expect(services.pid(unit)).toBeUndefined()
            expect(output).toContain(`- the service ${unit}`)
          }

          expect(output).toContain(`Removed Runner ${runner1} from Kitman and this machine.`)
          expect(output).toContain(`- ${dataDir}: snapshots, images, Harnesses, certificates, logins and logs`)
          expect(output).toContain(`- ${home}/.local/bin/kitman`)
          expect(output).not.toContain('Could not delete')
        }),
      env
    )
  )

  it.live(
    'removes everything when the Engine does not answer',
    () =>
      cliTest(
        home =>
          Effect.gen(function* () {
            const { services, kitman, runner1, expectNothingLeft, dataDir } = yield* joined(home)
            yield* startVm(`${dataDir}/engines/${runner1}`)
            process.kill(services.pid(`kitman-engine-${runner1}.service`) ?? 0, 'SIGSTOP')

            yield* kitman(['runner', 'remove', '--force'])

            yield* expectNothingLeft
            expect(yield* logged).not.toContain('Could not delete')
          }),
        env
      ),
    60_000
  )

  it.live.each([
    { at: 'its Engine', call: (id: string) => `systemctl --user disable --now kitman-engine-${id}.service` },
    { at: 'its data', call: (id: string) => `systemctl --user stop ${runnerSliceName(id)}` }
  ])('finishes a removal interrupted at $at when it runs again', ({ call }) =>
    cliTest(
      home =>
        Effect.gen(function* () {
          let stuck: string | undefined
          let reached = false

          const { api, kitman, runner1, expectNothingLeft, dataDir } = yield* joined(home, {
            stuckAt: each => {
              if (each !== stuck) return false
              reached = true

              return true
            }
          })

          yield* makeDir(`${dataDir}/logins/${runner1}`, { recursive: true })
          yield* writeText(`${dataDir}/logins/${runner1}/claude.json`, claudeLogin)

          stuck = call(runner1)
          const first = yield* Effect.forkChild(kitman(['runner', 'remove', '--force']))

          while (!reached) yield* Effect.sleep('10 millis')
          yield* Fiber.interrupt(first)
          stuck = undefined
          expect(yield* exists(dataDir)).toBe(true)

          yield* kitman(['runner', 'remove', '--force'])

          yield* expectNothingLeft
          expect(api.runners).toEqual([])

          const output = yield* logged

          for (const unit of servicesOf(runner1)) expect(output).toContain(`- the service ${unit}`)
          expect(output).toContain('It had your Claude login, a setup token.')
        }),
      env
    )
  )

  it.live('deletes the Claude login of the Runner, and says its kind and how to revoke it', () =>
    cliTest(
      home =>
        Effect.gen(function* () {
          const { kitman, runner1, expectNothingLeft, dataDir } = yield* joined(home)
          yield* makeDir(`${dataDir}/logins/${runner1}`, { recursive: true })
          yield* writeText(`${dataDir}/logins/${runner1}/claude.json`, claudeLogin)

          yield* kitman(['runner', 'remove'])

          yield* expectNothingLeft
          const output = yield* logged
          expect(output).toContain('It had your Claude login, a setup token.')
          expect(output).toContain('on claude.ai, open Settings > Account')
          expect(output).not.toContain('planted_Setup-Token')
        }),
      env
    )
  )

  it.live('asks before it ends work, and keeps everything unless the answer is yes', () =>
    cliTest(
      home =>
        Effect.gen(function* () {
          const { api, services, kitman, runner1, expectNothingLeft, dataDir } = yield* joined(home)
          yield* startVm(`${dataDir}/engines/${runner1}`)
          const joinedFiles = yield* everythingIn(home)
          const no = person('')
          const nobody = person(undefined)
          const yes = person('y')

          yield* kitman(['runner', 'remove']).pipe(no.at)

          expect(no.asked).toHaveLength(1)
          expect(yield* logged).toContain('is at work, with 1 Environment running')
          expect(yield* logged).toContain('Nothing removed')
          expect(yield* failureMessage(kitman(['runner', 'remove']).pipe(nobody.at))).toContain('--force')
          expect(yield* everythingIn(home)).toEqual(joinedFiles)
          expect(servicesOf(runner1).map(services.pid)).not.toContain(undefined)
          expect(api.runners).toHaveLength(1)

          yield* kitman(['runner', 'remove']).pipe(yes.at)

          yield* expectNothingLeft
        }),
      env
    )
  )

  it.live('counts what Steps run on the machine itself as work, and ends it without asking with --force', () =>
    cliTest(
      home =>
        Effect.gen(function* () {
          const { kitman, runner1, expectNothingLeft } = yield* joined(home)
          const ended: string[] = []
          let noted = false

          const work = Effect.provideService(RunnerWork, {
            running: runnerId =>
              removalNote(runnerId).pipe(
                Effect.tap(note => Effect.sync(() => void (noted = note?.process !== undefined))),
                Effect.as(2),
                Effect.orDie
              ),
            end: runnerId => Effect.sync(() => (ended.push(runnerId), []))
          })

          const no = person('n')

          yield* kitman(['runner', 'remove']).pipe(work, no.at)
          expect(yield* logged).toContain('is at work, with 2 programs of its Steps and checks running')
          // Which has the Runner claim nothing while the person answers.
          expect(noted).toBe(true)
          expect(yield* removalNote(runner1)).toBeUndefined()
          expect(ended).toEqual([])

          yield* kitman(['runner', 'remove', '--force']).pipe(work, no.at)
          expect(no.asked).toHaveLength(1)
          expect(ended).toEqual([runner1])
          yield* expectNothingLeft
        }),
      env
    )
  )

  it.live('works when Kitman cannot be reached, and says the Runner may still be listed', () =>
    cliTest(
      home =>
        Effect.gen(function* () {
          let unreachable = false
          const { api, kitman, runner1, expectNothingLeft } = yield* joined(home, { unreachable: () => unreachable })
          unreachable = true

          yield* kitman(['runner', 'remove'])

          yield* expectNothingLeft
          expect(api.runners).toHaveLength(1)
          const output = yield* logged
          expect(output).toContain(`Removed Runner ${runner1} from this machine.`)
          expect(output).toContain('Kitman could not be asked to remove it')
          expect(output).toContain('Runners page')
        }),
      env
    )
  )

  it.live('works when Kitman has already removed the Runner', () =>
    cliTest(
      home =>
        Effect.gen(function* () {
          const { api, kitman, expectNothingLeft } = yield* joined(home)
          api.runners.splice(0)

          yield* kitman(['runner', 'remove'])

          yield* expectNothingLeft
        }),
      env
    )
  )

  it.live('says what it could not delete and why, keeps kitman, and finishes once that is fixed', () =>
    cliTest(
      home =>
        Effect.gen(function* () {
          const { kitman, runner1, expectNothingLeft, dataDir } = yield* joined(home)
          const fs = yield* FileSystem.FileSystem
          const stuck = `${dataDir}/runs`

          const message = yield* failureMessage(
            kitman(['runner', 'remove']).pipe(
              Effect.provideService(FileSystem.FileSystem, {
                ...fs,
                remove: (path, options) =>
                  path === stuck
                    ? Effect.fail(
                        PlatformError.badArgument({ module: 'FileSystem', method: 'remove', description: 'EACCES' })
                      )
                    : fs.remove(path, options)
              })
            )
          )

          expect(message).toContain(`kitman runner remove --runner ${runner1}`)
          const output = yield* logged
          expect(output).toContain(`Partly removed Runner ${runner1}`)
          expect(output).toMatch(new RegExp(`Could not delete:\\n- ${stuck}: .*EACCES`, 'u'))
          expect(yield* exists(`${home}/.local/bin/kitman`)).toBe(true)
          expect(yield* exists(`${dataDir}/repos`)).toBe(false)

          yield* kitman(['runner', 'remove'])

          yield* expectNothingLeft
        }),
      env
    )
  )

  it.live('keeps what the user had before joining, and what a link in its data leads to', () =>
    cliTest(
      home =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          yield* storeSession(apiUrl, { accessToken: 'mine' })
          yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'ws-1' })

          for (const directory of ['.kitman/notes', '.config/systemd/user', '.local/bin', 'project'])
            yield* makeDir(`${home}/${directory}`, { recursive: true })
          yield* writeText(`${home}/.config/systemd/user/mine.service`, '[Service]\n')
          yield* writeText(`${home}/project/mine`, 'mine')
          const { kitman, expectNothingLeft, dataDir } = yield* joined(home)
          yield* fs.symlink(`${home}/project`, `${dataDir}/runs/link`)
          // As Go keeps its modules.
          yield* makeDir(`${dataDir}/cache/go/mod`, { recursive: true })
          yield* writeText(`${dataDir}/cache/go/mod/file`, '', { mode: 0o444 })
          yield* fs.chmod(`${dataDir}/cache/go/mod`, 0o555)

          yield* kitman(['runner', 'remove'])

          yield* expectNothingLeft
          expect(yield* readText(`${home}/project/mine`)).toBe('mine')
          expect(sessionForApi(yield* readAuthStore(), apiUrl)).toBeDefined()
        }),
      env
    )
  )

  it.live('deletes only the Runner’s own files in a project it was given as its directory', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* makeDir(`${home}/project/.kitman`, { recursive: true })
        yield* writeText(`${home}/project/.kitman/config.json`, '{}')
        const { kitman, runner1, expectNothingLeft } = yield* joined(home)
        expect(yield* exists(`${home}/project/.kitman/engines/${runner1}`)).toBe(true)

        yield* kitman(['runner', 'remove'])

        yield* expectNothingLeft
      }).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnvRecord({
            ...env,
            HOME: home,
            XDG_CONFIG_HOME: home,
            KITMAN_HERDR_ROOT_DIR: `${home}/project`
          })
        )
      )
    )
  )
})

describe('kitman runner remove on a Mac', () => {
  it.live('deletes the service, its log, the data directory and kitman', () =>
    cliTest(
      home =>
        Effect.gen(function* () {
          const api = fakeKitman(['kp_one'])
          const services = fakeServiceManager('darwin')

          const kitman = (args: readonly string[]) =>
            runEffect([...args, '--api-url', apiUrl]).pipe(
              withFetch(api.fetch),
              Effect.provideService(ServiceManager, services.manager)
            )

          const before = yield* everythingIn(home)
          yield* kitman(['pair', 'kp_one'])
          yield* makeDir(`${home}/Library/Logs/kitman`, { recursive: true })
          yield* writeText(`${home}/Library/Logs/kitman/kitman-runner-runner-1.log`, 'started')
          yield* makeDir(`${home}/.kitman/runner/data/repos`, { recursive: true })

          yield* kitman(['runner', 'remove'])

          expect(yield* everythingIn(home)).toEqual(before)
          expect(services.calls).toContain('launchctl bootout gui/501/dev.kitman.kitman-runner-runner-1')
        }),
      env
    )
  )

  it.live('deletes the data directory that the service sets', () =>
    cliTest(
      home =>
        Effect.gen(function* () {
          const api = fakeKitman(['kp_one'])

          const kitman = (args: readonly string[]) =>
            runEffect([...args, '--api-url', apiUrl]).pipe(
              withFetch(api.fetch),
              Effect.provideService(ServiceManager, fakeServiceManager('darwin').manager)
            )

          yield* kitman(['pair', 'kp_one'])
          const plist = `${home}/Library/LaunchAgents/dev.kitman.kitman-runner-runner-1.plist`
          const set = `<dict><key>KITMAN_HOME</key><string>${home}/my runner</string>`
          yield* writeText(
            plist,
            (yield* readText(plist)).replace('<dict><key>PATH</key>', () => `${set}<key>PATH</key>`)
          )
          yield* makeDir(`${home}/my runner/runner/data/repos`, { recursive: true })

          yield* kitman(['runner', 'remove'])

          // The directory itself is one the user chose.
          expect(yield* exists(`${home}/my runner/runner`)).toBe(false)
        }),
      env
    )
  )
})
