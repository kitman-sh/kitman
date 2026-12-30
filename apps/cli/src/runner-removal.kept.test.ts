import { describe, expect, it } from '@effect/vitest'
import { EnvironmentImage, GiB } from '@kitman/agent-runtime/environment/engine'
import { unixSocketsAllowed } from '@kitman/agent-runtime/unix-sockets.test-support'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as PlatformError from 'effect/PlatformError'
import { agentCredentialForApi, readAuthStore, sessionForApi, storeAgentCredential, storeSession } from './auth'
import { writeUserConfig } from './config'
import { apiUrl, servicesOf } from './pairing.test-support'
import { forgetRemoval, removalNote, watchRemoval } from './removal-note'
import { recordRunner } from './runner-record'
import { OpenRunnerEngine } from './runner-engine'
import { cliTest, exists, failureMessage, logged, makeDir, readText, writeText } from './test-support'
import { vmMachine } from './vm-machine.test-support'
import { env, everythingIn, joined, running, startFromFile, person } from './runner-removal.test-support'

describe.skipIf(!unixSocketsAllowed || process.platform !== 'linux')(
  'what kitman runner remove leaves, and what it still finds',
  () => {
    it.live(
      'leaves another Runner of the machine working, and what both use until that one goes too',
      () =>
        cliTest(
          home =>
            Effect.gen(function* () {
              const { api, services, kitman, runner1, expectNothingLeft, dataDir } = yield* joined(home, {
                codes: ['kp_one', 'kp_runner']
              })

              yield* kitman(['pair', 'kp_runner', '--vm'])
              const pids = servicesOf('runner-7').map(services.pid)
              expect(pids).not.toContain(undefined)
              yield* makeDir(`${dataDir}/repos/repo-1`, { recursive: true })

              expect(yield* failureMessage(kitman(['runner', 'remove']))).toContain('choose one with --runner')
              yield* kitman(['runner', 'remove', '--runner', runner1])

              expect(servicesOf('runner-7').map(services.pid)).toEqual(pids)
              expect(servicesOf(runner1).map(services.pid)).toEqual([undefined, undefined, undefined])
              expect(yield* exists(`${dataDir}/engines/${runner1}`)).toBe(false)
              expect(yield* exists(`${dataDir}/engines/runner-7/versions`)).toBe(true)
              expect(yield* exists(`${dataDir}/repos/repo-1`)).toBe(true)
              expect(yield* readText(`${home}/.local/bin/kitman`)).toContain('v1.2.3')
              const auth = yield* readAuthStore()
              expect(agentCredentialForApi(auth, apiUrl, 'herdr-runner:runner-7')).toBeDefined()
              expect(agentCredentialForApi(auth, apiUrl, `herdr-runner:${runner1}`)).toBeUndefined()
              expect(yield* logged).toContain(`${dataDir}, which Runner runner-7 may use`)

              yield* kitman(['runner', 'engine', 'status', '--runner', 'runner-7'])
              expect(yield* logged).toMatch(/engines\/runner-7\/engine\.sock \(answers\)/u)

              yield* kitman(['runner', 'remove'])

              yield* expectNothingLeft
              expect(api.changes).toContain('DELETE /v1/runners/runner-7')
            }),
          env
        ),
      60_000
    )

    it.live(
      'leaves a Runner started from a credential file working, which has no service or stored credential',
      () =>
        cliTest(
          home =>
            Effect.gen(function* () {
              const { api, kitman, runner1, expectNothingLeft, dataDir } = yield* joined(home, {
                codes: ['kp_one', 'kp_runner']
              })

              const file = yield* startFromFile(home, 'kp_runner', kitman)
              yield* makeDir(`${dataDir}/repos/repo-1`, { recursive: true })

              yield* kitman(['runner', 'remove', '--runner', runner1, '--force'])

              expect(yield* exists(`${dataDir}/repos/repo-1`)).toBe(true)
              expect(yield* exists(`${dataDir}/engines/${runner1}`)).toBe(false)
              expect(yield* readText(`${home}/.local/bin/kitman`)).toContain('v1.2.3')
              const output = yield* logged
              expect(output).toContain(`${dataDir}, which Runner runner-7 may use`)
              expect(output).toContain('the kitman program, which Runner runner-7 may use')
              expect(output).toContain('run `kitman runner remove --runner runner-7`')

              yield* kitman(['runner', 'remove', '--force'])

              expect(api.changes).toContain('DELETE /v1/runners/runner-7')
              expect(yield* logged).toContain(`${file}, the credential you gave the Runner`)
              expect(yield* exists(file)).toBe(true)
              yield* Effect.flatMap(FileSystem.FileSystem, fs => fs.remove(`${home}/mounted`, { recursive: true }))
              yield* expectNothingLeft
            }),
          env
        ),
      60_000
    )

    it.live('leaves the data and kitman to a Runner that only its data tells of', () =>
      cliTest(
        home =>
          Effect.gen(function* () {
            const { kitman, expectNothingLeft, dataDir } = yield* joined(home)
            yield* makeDir(`${dataDir}/authorities/runner-9`, { recursive: true })
            yield* makeDir(`${dataDir}/repos/repo-1`, { recursive: true })

            yield* kitman(['runner', 'remove', '--force'])

            expect(yield* exists(`${dataDir}/repos/repo-1`)).toBe(true)
            expect(yield* exists(`${home}/.local/bin/kitman`)).toBe(true)

            yield* kitman(['runner', 'remove', '--runner', 'runner-9', '--force'])

            yield* expectNothingLeft
          }),
        env
      )
    )

    it.live('ends a Runner that runs outside a service', () =>
      cliTest(
        home =>
          Effect.gen(function* () {
            const { kitman, runner1, expectNothingLeft, dataDir } = yield* joined(home)
            const outside = yield* running('sleep', ['600'])
            yield* recordRunner(runner1, outside.pid ?? 0, { apiUrl, dataDir })

            yield* kitman(['runner', 'remove', '--force'])

            expect(outside.signalCode).toBe('SIGTERM')
            yield* expectNothingLeft
          }),
        env
      )
    )

    it.live('asks before it ends work that is claimed and runs nothing yet', () =>
      cliTest(
        home =>
          Effect.gen(function* () {
            const { kitman, runner1, expectNothingLeft } = yield* joined(home)
            let held = 1
            const no = person('n')
            yield* watchRemoval(runner1, () => held)

            yield* kitman(['runner', 'remove']).pipe(no.at)

            expect(yield* logged).toContain('is at work, with 1 Step or check claimed')
            expect(yield* removalNote(runner1)).toBeUndefined()

            held = 0
            yield* kitman(['runner', 'remove']).pipe(no.at)

            expect(no.asked).toHaveLength(1)
            yield* forgetRemoval(runner1)
            yield* expectNothingLeft
          }),
        env
      )
    )

    it.live(
      'lists no Environment as deleted that its Engine did not delete and whose service is left',
      () =>
        cliTest(
          home =>
            Effect.gen(function* () {
              const { engine, kitman, runner1 } = yield* joined(home)
              const fs = yield* FileSystem.FileSystem
              const unit = `${home}/.config/systemd/user/kitman-engine-${runner1}.service`

              const spec = {
                runnerId: runner1,
                work: { kind: 'other' },
                image: EnvironmentImage.make('/environment.tar'),
                cpus: 1,
                memory: GiB.make(1)
              } as const

              yield* engine.create(spec)
              yield* engine.create(spec)
              let removed = 0

              const removesOne = {
                ...engine,
                remove: (id: Parameters<typeof engine.remove>[0]) => {
                  removed += 1

                  return removed === 1 ? engine.remove(id) : Effect.never
                }
              }

              const message = yield* failureMessage(
                kitman(['runner', 'remove', '--force']).pipe(
                  Effect.provideService(OpenRunnerEngine, () => Effect.succeed(removesOne)),
                  Effect.provideService(FileSystem.FileSystem, {
                    ...fs,
                    remove: (path, options) =>
                      path === unit
                        ? Effect.fail(
                            PlatformError.badArgument({ module: 'FileSystem', method: 'remove', description: 'EACCES' })
                          )
                        : fs.remove(path, options)
                  })
                )
              )

              expect(message).toContain('is still on this machine')
              expect(yield* logged).toContain('- 1 Environment\n')
            }),
          env
        ),
      60_000
    )

    it.live('leaves a program of the user that has a file of the Engine open', () =>
      cliTest(
        home =>
          Effect.gen(function* () {
            const { kitman, runner1, dataDir } = yield* joined(home)
            const log = `${dataDir}/engines/${runner1}/mine.log`
            yield* writeText(log, '')
            const tail = yield* running('tail', ['-f', log])

            yield* kitman(['runner', 'remove', '--force'])

            expect(tail.signalCode).toBeNull()
            expect(yield* exists(dataDir)).toBe(false)
          }),
        env
      )
    )

    it.live('deletes the directories around the data when an interrupted removal left only those', () =>
      cliTest(
        home =>
          Effect.gen(function* () {
            const { kitman, expectNothingLeft, dataDir } = yield* joined(home)
            yield* Effect.flatMap(FileSystem.FileSystem, fs => fs.remove(dataDir, { recursive: true }))

            yield* kitman(['runner', 'remove', '--force'])

            yield* expectNothingLeft
          }),
        env
      )
    )

    it.live('leaves nothing of a Runner that joined with the sign-in already here', () =>
      cliTest(
        home =>
          Effect.gen(function* () {
            yield* storeSession(apiUrl, { accessToken: 'mine' })
            yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'ws-1' })
            const { kitman } = yield* vmMachine(home, { installedEngine: true })
            const before = yield* everythingIn(home)

            yield* kitman(['pair', '--vm'])
            yield* kitman(['runner', 'remove', '--force'])

            expect(yield* everythingIn(home)).toEqual(before)
          }),
        env
      )
    )

    it.live('signs the person out of what joining signed them in to, and keeps the credentials of their tools', () =>
      cliTest(
        home =>
          Effect.gen(function* () {
            const { kitman } = yield* joined(home)
            const key = { kty: 'OKP' }
            yield* storeAgentCredential(apiUrl, 'mcp', { agentId: 'agent-9', privateKeyJwk: key, publicKeyJwk: key })

            yield* kitman(['runner', 'remove', '--force'])

            const auth = yield* readAuthStore()
            expect(sessionForApi(auth, apiUrl)).toBeUndefined()
            expect(agentCredentialForApi(auth, apiUrl, 'mcp')).toBeDefined()
          }),
        env
      )
    )
  }
)
