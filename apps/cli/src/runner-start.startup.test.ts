import { describe, expect, it, vi } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { writeAuthStore } from './auth'
import { ContainerMarkers, RunningKitmanVersion } from './commands'
import { containers, outdated } from './runner-start.startup.test-support'
import {
  apiUrl,
  type Call,
  fakeKitman,
  prependToPath,
  setPath,
  storeRunnerCredential,
  createRunnerStartWork
} from './runner-start.test-support'
import { cliTest, failureMessage, loggedErrors, makeDir, readText, runnerRelease, writeText } from './test-support'

const ownerSession = writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'owner-token' } } })

const ReportedVersion = Schema.Struct({ version: Schema.String })

const { work, start, runAdvancing } = createRunnerStartWork()

const importKey = crypto.subtle.importKey.bind(crypto.subtle)

const sign = crypto.subtle.sign.bind(crypto.subtle)

vi.spyOn(crypto.subtle, 'importKey').mockImplementation((...args: Parameters<typeof importKey>) =>
  work.during(importKey(...args))
)

vi.spyOn(crypto.subtle, 'sign').mockImplementation((...args) => work.during(sign(...args)))

describe('kitman runner start', () => {
  it.live('signs in with its own credential, with no owner session, and registers its replica and heartbeats', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const kitman = fakeKitman()
        yield* storeRunnerCredential

        yield* failureMessage(start(kitman.fetch))

        expect(kitman.calls.map(call => call.route)).toEqual([
          'POST /v1/runners/runner-1/heartbeat',
          'POST /v1/runners/runner-1/replicas',
          'POST /v1/runners/runner-1/heartbeat',
          'POST /v1/runners/runner-1/replicas/replica-1/heartbeat',
          'POST /v1/runners/runner-1/replicas/replica-1/stop'
        ])
        expect(kitman.calls[2]?.body).toMatchObject({ problems: [] })

        for (const call of kitman.calls) expect(call.authorization).toMatch(/^Bearer ey/)
      })
    )
  )

  it.live('reports no problems as it starts however full the disk of the machine running the tests is', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* makeDir(`${home}/bin`)
        yield* writeText(
          `${home}/bin/df`,
          "#!/bin/sh\necho 'Filesystem 1024-blocks Used Available Capacity Mounted on'\necho '/dev/host 1000000000 999000000 1000000 100% /'\n",
          { mode: 0o755 }
        )

        yield* Effect.acquireRelease(
          Effect.sync(() => prependToPath(`${home}/bin`)),
          previous => Effect.sync(() => setPath(previous))
        )

        const kitman = fakeKitman()
        yield* storeRunnerCredential

        yield* failureMessage(start(kitman.fetch))

        expect(kitman.calls[2]?.body).toMatchObject({ problems: [] })
      })
    )
  )

  it.live('asks the Docker of the machine running the tests nothing as it starts, however slowly that answers', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* makeDir(`${home}/bin`)
        yield* writeText(`${home}/bin/docker`, `#!/bin/sh\necho "docker $*" >> "${home}/docker.log"\nexec sleep 60\n`, {
          mode: 0o755
        })

        yield* Effect.acquireRelease(
          Effect.sync(() => prependToPath(`${home}/bin`)),
          previous => Effect.sync(() => setPath(previous))
        )

        yield* storeRunnerCredential

        yield* failureMessage(start(fakeKitman().fetch))

        expect(yield* readText(`${home}/docker.log`).pipe(Effect.orElseSucceed(() => ''))).toBe('')
      })
    )
  )

  it.live('reports the version it runs on every heartbeat, and the new one once it restarts on it', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* storeRunnerCredential

        const reportedVersions = (calls: readonly Call[]) =>
          calls.flatMap(({ route, body }) =>
            route === 'POST /v1/runners/runner-1/heartbeat' && Schema.is(ReportedVersion)(body) ? [body.version] : []
          )

        const before = fakeKitman()
        yield* failureMessage(
          start(before.fetch).pipe(Effect.provideService(RunningKitmanVersion, '0.10.51-101-gbd2b2002'))
        )

        const after = fakeKitman()
        yield* failureMessage(
          start(after.fetch).pipe(Effect.provideService(RunningKitmanVersion, '0.10.51-112-g3fbb44e6'))
        )

        expect(reportedVersions(before.calls)).toEqual(['0.10.51-101-gbd2b2002', '0.10.51-101-gbd2b2002'])
        expect(reportedVersions(after.calls)).toEqual(['0.10.51-112-g3fbb44e6', '0.10.51-112-g3fbb44e6'])
      })
    )
  )

  const problems = [
    {
      problem: 'credential_missing',
      credential: false,
      answer: () => undefined,
      fix: ['kitman pair']
    },
    {
      problem: 'credential_refused',
      credential: true,
      answer: (route: string) =>
        route === 'POST /v1/runners/runner-1/heartbeat'
          ? Response.json({ error: { code: 'agent_revoked', message: 'Agent revoked' } }, { status: 401 })
          : undefined,
      fix: ['kitman pair']
    },
    {
      problem: 'runner_removed',
      credential: true,
      answer: (route: string) =>
        route === 'POST /v1/runners/runner-1/heartbeat'
          ? Response.json({ error: { code: 'not_found', message: 'Runner not found' } }, { status: 404 })
          : undefined,
      fix: ['kitman pair', 'kitman runner remove']
    }
  ] as const

  for (const { problem, credential, answer, fix } of problems)
    it.effect(`stops with exit 0 on ${problem}, printing it and its fix, and never uses the owner session`, () =>
      cliTest(() =>
        Effect.gen(function* () {
          const kitman = fakeKitman(answer)
          yield* ownerSession

          if (credential) yield* storeRunnerCredential

          expect((yield* runAdvancing(start(kitman.fetch))).failure).toBeUndefined()

          const printed = yield* loggedErrors

          expect(printed).toContain(problem)

          for (const command of fix) expect(printed).toContain(command)
          expect(kitman.calls.filter(call => call.authorization === 'Bearer owner-token')).toEqual([])
          expect(kitman.calls.filter(call => call.route !== 'POST /v1/runners/runner-1/heartbeat')).toEqual([])
        })
      )
    )

  for (const { where, inContainer } of containers)
    it.effect(
      `${inContainer ? 'stops on update_required' : 'installs the release Kitman serves and exits onto it'} when Kitman refuses its client protocol as it starts ${where}`,
      () =>
        cliTest(home =>
          Effect.gen(function* () {
            const release = runnerRelease(apiUrl, 'v2.0.0')
            const kitman = fakeKitman(route => outdated(route) ?? release.answer(route.replace(/^GET /u, '')))
            yield* storeRunnerCredential
            yield* makeDir(`${home}/.local/bin`, { recursive: true })
            yield* writeText(`${home}/.dockerenv`, '')

            const { failure } = yield* runAdvancing(
              start(kitman.fetch).pipe(
                Effect.provideService(ContainerMarkers, inContainer ? [`${home}/.dockerenv`] : [])
              )
            )

            if (inContainer) {
              expect(failure).toBeUndefined()
              expect(yield* loggedErrors).toContain('update_required')
            } else expect(failure).toContain('Updated to kitman v2.0.0')

            expect(kitman.calls.map(call => call.route)).toEqual([
              'POST /v1/runners/runner-1/heartbeat',
              ...(inContainer ? [] : ['GET /v1/runner-release', expect.stringMatching(/^GET \/v1\/runner-release\//u)])
            ])
          })
        )
    )

  for (const { where, inContainer } of containers)
    it.effect(
      `starts again 10 minutes later when the Kitman refusing its client protocol serves no newer kitman, as an old API task does mid-deploy, ${where}`,
      () =>
        cliTest(home =>
          Effect.gen(function* () {
            const release = runnerRelease(apiUrl, 'v2.0.0')

            const kitman = fakeKitman(
              (route, nth) => (nth === 1 ? outdated(route) : undefined) ?? release.answer(route.replace(/^GET /u, ''))
            )

            yield* storeRunnerCredential
            yield* makeDir(`${home}/.local/bin`, { recursive: true })
            yield* writeText(`${home}/.dockerenv`, '')

            const { seconds, failure } = yield* runAdvancing(
              start(kitman.fetch).pipe(
                Effect.provideService(ContainerMarkers, inContainer ? [`${home}/.dockerenv`] : []),
                Effect.provideService(RunningKitmanVersion, 'v2.0.0')
              ),
              900
            )

            expect(failure).toContain('open the Runner RPC')
            expect(seconds).toBeGreaterThanOrEqual(600)

            expect(kitman.calls.map(call => call.route).slice(0, 4)).toEqual([
              'POST /v1/runners/runner-1/heartbeat',
              'GET /v1/runner-release',
              'POST /v1/runners/runner-1/heartbeat',
              'POST /v1/runners/runner-1/replicas'
            ])
          })
        )
    )
})
