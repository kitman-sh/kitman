import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it, vi } from '@effect/vitest'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { type ResolvedChecks, type VerificationWorkUnit } from '@kitman/core'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Result from 'effect/Result'
import * as Stream from 'effect/Stream'
import { engineRunningHere, inVm, kitmanTestImage as image, verifying } from './check-engine.test-support'
import { dockerCheckDaemon } from './check-docker'
import { CheckEnvironmentLost } from './check-environment'
import {
  budget,
  failing,
  none,
  type Options,
  passing,
  refusal,
  reportedBy,
  sandboxed
} from './check-environment.test-support'
import { makeCheckEnvironments } from './check-environments'
import { dockerCheckPostgres } from './check-postgres'
import { CheckPostgresImage } from './check-postgres-container'
import { checkedOrigin, checkedWork, declaringCommands } from './checked-origin.test-support'
import { runCommand } from './command'
import { EngineUnavailable, EnvironmentImage, type EngineValue, type EnvironmentNetwork } from './environment/engine'
import type { VerificationSandbox } from './verification-executor'

// The scripts are written for the GNU tools of an Environment, and read Linux's /proc.
describe.skipIf(process.platform !== 'linux')("a Verification's checks in an Environment", () => {
  describe('whose Runner stops', () => {
    const gated = (gate: string) => ({
      name: 'gated',
      command: `echo begun; while [ ! -e ${gate} ]; do sleep 0.05; done; echo done >&2`
    })

    const underWay = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const here = yield* engineRunningHere()
      const gate = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-gate-' })}/open`
      const names = () => here.memory.ran.flatMap(({ name }) => (name === undefined ? [] : [name]))

      return {
        here,
        gated: gated(gate),
        open: fs.writeFileString(gate, ''),
        names,
        /** Verifies until the check `name` runs, then stops as a Runner does. */
        stoppedDuring: (name: string, verification: VerificationWorkUnit, options: Options = {}) =>
          Effect.gen(function* () {
            const environments = makeCheckEnvironments({
              engine: here.engine,
              runnerId: 'runner-1',
              noteKey: 'note-key'
            })

            const running = yield* Effect.forkChild(
              verifying({ sandbox: inVm(here.engine, undefined, { environments }), ...options }, verification)
            )

            yield* Effect.sleep('20 millis').pipe(
              Effect.repeat({ while: () => !names().includes(name) }),
              Effect.raceFirst(Effect.andThen(Fiber.join(running), Effect.die(`${name} never ran`)))
            )
            yield* environments.leave(verification.id)
            yield* Fiber.interrupt(running)

            return yield* reportedBy(environments)
          }),
        again: (verification: VerificationWorkUnit, options: Options = {}) =>
          verifying({ sandbox: inVm(here.engine), ...options }, verification)
      }
    })

    it.live('are followed from the start of their output, none run twice', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { here, gated: check, open, names, stoppedDuring, again } = yield* underWay
        const report = '<testsuites><testsuite name="s"><testcase classname="s" name="works"/></testsuite></testsuites>'
        const reports = { name: 'reports', command: `echo '${report}' >"$KITMAN_RUN_FILES_DIR/junit.xml"` }
        const verification = checkedWork(repository, [reports, check, failing])
        yield* stoppedDuring('gated', verification)

        expect(yield* here.engine.list({})).toMatchObject([{ id: 'environment-1', state: 'running' }])

        const carriedOn = yield* Effect.forkChild(again(verification))
        yield* Effect.sleep('1 second')
        yield* open
        const outcome = yield* Fiber.join(carriedOn)

        expect(outcome.evidence?.head.checks).toMatchObject([
          { name: 'reports', status: 'passed', tests: { ranDigests: [expect.any(String)] } },
          { name: 'gated', status: 'passed', exitCode: 0, outputTail: 'begun\ndone\n' },
          { name: 'lint', status: 'failed', exitCode: 3, outputTail: 'new\n' }
        ])
        expect(outcome.evidence?.head.checks[1]?.durationMs).toBeGreaterThan(500)
        expect(names()).toEqual(['@setup', 'reports', 'gated', 'lint', '@setup', 'reports', 'gated', 'lint'])
        expect(here.removed).toEqual(['environment-1'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('are not reported lost when another attempt adopts their Environment', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { here, gated: check, open, stoppedDuring, again } = yield* underWay
        const verification = checkedWork(repository, [check])
        const environments = makeCheckEnvironments({ engine: here.engine, runnerId: 'runner-1', noteKey: 'note-key' })

        expect(yield* stoppedDuring('gated', verification)).toEqual([])
        yield* open
        yield* again(verification, { sandbox: inVm(here.engine, undefined, { environments }) })

        expect(yield* reportedBy(environments)).toEqual([
          { environment: 'environment-1', workUnitId: verification.id, backend: 'vm', carriedOn: true, end: 'ended' }
        ])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('count when they finished while no Runner followed them', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { here, gated: check, open, names, stoppedDuring, again } = yield* underWay
        const verification = checkedWork(repository, [check])
        yield* stoppedDuring('gated', verification)
        yield* open
        const ended = Effect.map(here.engine.noted('environment-1'), noted => noted.at(-1)?.exit !== undefined)

        while (!(yield* ended)) yield* Effect.sleep('20 millis')
        yield* Effect.sleep('2 seconds')

        // Longer ago than a check may run.
        const outcome = yield* again(verification, { checkTimeout: '2 seconds' })

        expect(outcome.evidence?.head.checks).toMatchObject([{ status: 'passed', outputTail: 'begun\ndone\n' }])
        expect(outcome.evidence?.head.checks[0]?.durationMs).toBeLessThan(2000)
        expect(names()).toEqual(['@setup', 'gated', '@setup', 'gated'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('carry on from their setup', () =>
      Effect.gen(function* () {
        const { here, gated: check, open, names, stoppedDuring, again } = yield* underWay

        const repository = yield* checkedOrigin({
          main: {},
          feature: {
            '.devcontainer/devcontainer.json': encodeUnknownJsonStringSync({
              postCreateCommand: `echo set up >>set-up; ${check.command}`
            })
          }
        })

        const verification = checkedWork(repository, [{ name: 'shows', command: 'cat set-up' }])
        yield* stoppedDuring('@setup', verification)
        yield* open

        expect((yield* again(verification)).evidence?.head.checks).toMatchObject([{ outputTail: 'set up\n' }])
        expect(names().slice(0, 2)).toEqual(['@setup', 'shows'])
        expect(here.removed).toEqual(['environment-1'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('stay timed out', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { gated: check, open, names, stoppedDuring, again } = yield* underWay
        const verification = checkedWork(repository, [{ name: 'slow', command: 'echo slow; sleep 60' }, check])
        yield* stoppedDuring('gated', verification, { checkTimeout: '3 seconds' })
        yield* open

        expect((yield* again(verification, { checkTimeout: '3 seconds' })).evidence?.head.checks).toMatchObject([
          { name: 'slow', status: 'failed', outputTail: 'slow\nTimed out' },
          { name: 'gated', status: 'passed' }
        ])
        expect(names().slice(0, 4)).toEqual(['@setup', 'slow', 'gated', '@setup'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('keep the commits they began with when the target branch moves', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { gated: check, open, names, stoppedDuring, again } = yield* underWay
        const verification = checkedWork(repository, [check])
        yield* stoppedDuring('gated', verification)
        yield* runCommand('git', ['-C', repository.url, 'update-ref', 'refs/heads/main', repository.other])
        yield* open

        expect((yield* again(verification)).evidence?.baseline?.revision).toBe(repository.main)
        expect(names()).toEqual(['@setup', 'gated', '@setup', 'gated'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('carry on once an Engine that was away answers', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { here, gated: check, open, names, again } = yield* underWay
        const verification = checkedWork(repository, [check])

        const away: EngineValue = {
          ...here.engine,
          follow: command =>
            names().includes('gated')
              ? Stream.fail(new EngineUnavailable({ reason: 'it restarts' }))
              : here.engine.follow(command)
        }

        const environments = makeCheckEnvironments({ engine: here.engine, runnerId: 'runner-1', noteKey: 'note-key' })
        const end = { environment: 'environment-1', workUnitId: verification.id, backend: 'vm' }

        expect(
          yield* Effect.flip(verifying({ sandbox: inVm(away, undefined, { environments }) }, verification))
        ).toBeInstanceOf(CheckEnvironmentLost)
        expect(here.removed).toEqual([])
        expect(yield* reportedBy(environments)).toEqual([{ ...end, end: 'lost', loss: 'engine' }])
        yield* open

        expect(
          (yield* again(verification, { sandbox: inVm(here.engine, undefined, { environments }) })).evidence?.head
            .checks
        ).toMatchObject([{ outputTail: 'begun\ndone\n' }])
        expect(yield* reportedBy(environments)).toEqual([{ ...end, carriedOn: true, end: 'ended' }])
        expect(names()).toEqual(['@setup', 'gated', '@setup', 'gated'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('run anew from where Kitman asks for something else', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { here, gated: check, names, stoppedDuring, again } = yield* underWay
        yield* stoppedDuring('gated', checkedWork(repository, [passing, check]))
        const left = yield* here.engine.noted('environment-1')

        expect((yield* again(checkedWork(repository, [passing, failing]))).evidence?.head.checks).toMatchObject([
          { name: 'test', outputTail: 'ok\nagain\n' },
          { name: 'lint', status: 'failed', exitCode: 3 }
        ])
        expect(left.at(-1)?.exit).toBeUndefined()
        expect(names().slice(0, 4)).toEqual(['@setup', 'test', 'gated', 'lint'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('have timed out when they ran for longer than they may while no Runner followed them', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { here, gated: check, open, stoppedDuring, again } = yield* underWay
        const verification = checkedWork(repository, [check])
        yield* stoppedDuring('gated', verification)
        yield* Effect.sleep('2500 millis')
        yield* open
        const ended = Effect.map(here.engine.noted('environment-1'), noted => noted.at(-1)?.exit !== undefined)

        while (!(yield* ended)) yield* Effect.sleep('20 millis')

        expect((yield* again(verification, { checkTimeout: '2 seconds' })).evidence?.head.checks).toMatchObject([
          { name: 'gated', status: 'failed', outputTail: 'begun\ndone\nTimed out' }
        ])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('are lost, and none fails, when Egress restarted under one that failed while no Runner followed it', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { here, gated: check, open, stoppedDuring, again } = yield* underWay
        const verification = checkedWork(repository, [{ ...check, command: `${check.command}; exit 7` }])
        yield* stoppedDuring('gated', verification)
        yield* here.memory.stopEgress
        yield* here.memory.startEgress
        yield* open

        expect(yield* Effect.flip(again(verification))).toEqual(
          new CheckEnvironmentLost({ reason: 'its Egress stopped while it ran, and it failed' })
        )
        expect(here.removed).toEqual(['environment-1'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('keep a failure from before Egress restarted under a later one', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { here, gated: check, open, stoppedDuring, again } = yield* underWay
        const verification = checkedWork(repository, [failing, check])
        yield* stoppedDuring('gated', verification)
        yield* here.memory.stopEgress
        yield* here.memory.startEgress
        yield* open

        expect((yield* again(verification)).evidence?.head.checks).toMatchObject([
          { name: 'lint', status: 'failed', exitCode: 3 },
          { name: 'gated', status: 'passed' }
        ])
        expect(here.removed).toEqual(['environment-1'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('start over when a check wrote among the notes of what ran', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { here, gated: check, open, names, stoppedDuring, again } = yield* underWay
        const verification = checkedWork(repository, [check])
        yield* stoppedDuring('gated', verification)
        const [opened] = yield* here.engine.noted('environment-1')
        const forged = opened?.note.replaceAll(repository.feature, repository.other) ?? ''
        expect(forged).toContain(repository.other)
        yield* here.engine.run('environment-1', { command: ['true'], note: forged })
        yield* open

        expect((yield* again(verification)).evidence?.head.revision).toBe(repository.feature)
        expect(names()).toHaveLength(6)
        expect(here.removed).toEqual(['environment-1', 'environment-2'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('start over when the note of a step is gone', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { here, gated: check, open, stoppedDuring, again } = yield* underWay
        const verification = checkedWork(repository, [check])
        yield* stoppedDuring('gated', verification)
        yield* open

        const without: EngineValue = {
          ...here.engine,
          noted: environment => Effect.map(here.engine.noted(environment), noted => noted.toSpliced(1, 1))
        }

        expect((yield* again(verification, { sandbox: inVm(without) })).evidence?.head.checks).toMatchObject([
          { status: 'passed' }
        ])
        expect(here.removed).toEqual(['environment-1', 'environment-2'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live.each([
      ['image', { sandbox: { image: EnvironmentImage.make(`registry.test/environment@sha256:${'1'.repeat(64)}`) } }],
      ['size', { budget }]
    ] as const)('start over when their Environment would now have another %s', ([, changed]) =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { here, gated: check, open, stoppedDuring, again } = yield* underWay
        const verification = checkedWork(repository, [check])
        yield* stoppedDuring('gated', verification)
        yield* open

        yield* again(verification, {
          ...changed,
          sandbox: { ...inVm(here.engine), ...('sandbox' in changed ? changed.sandbox : undefined) }
        })

        expect(here.removed).toEqual(['environment-1', 'environment-2'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    const onPostgres = { name: 'database', command: 'printf %s "$POSTGRES_URL"' }

    const withPostgres = {
      main: {
        'kitman.config.ts': `import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  checks: { database: 'true' },
  sandbox: { services: [{ kind: 'postgres', checks: ['database'] }] }
})
`
      },
      feature: {}
    }

    const postgresStarts = (calls: readonly string[]) => calls.filter(call => call.startsWith('run ')).length

    it.live('keep their Postgres', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(withPostgres)
        const { here, gated: check, open, names, stoppedDuring, again } = yield* underWay
        const slow = { ...onPostgres, command: `${check.command}; ${onPostgres.command}` }
        const checks = [slow, { ...onPostgres, name: 'after' }]
        const options = { resolveChecks: () => Effect.succeed({ checks }) }
        const verification = checkedWork(repository, [])
        yield* stoppedDuring('database', verification, options)
        const left = yield* here.dockerCalls
        expect(postgresStarts(left)).toBe(1)
        expect(left.some(call => call.startsWith('rm '))).toBe(false)
        yield* open

        const outcome = yield* again(verification, options)

        expect(outcome.evidence?.head.checks).toMatchObject([
          { status: 'passed', outputTail: expect.stringMatching(/@127\.0\.0\.1:40001\/kitman$/u) },
          { status: 'passed' }
        ])
        expect(outcome.evidence?.baseline?.checks[0]?.outputTail).toContain(':40002/')
        expect(names().filter(name => name === 'database')).toHaveLength(2)
        const calls = yield* here.dockerCalls
        expect(postgresStarts(calls)).toBe(2)
        expect(calls.filter(call => call.startsWith('rm '))).toHaveLength(2)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('are lost when one has to run on a Postgres that is gone', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(withPostgres)
        const { here, gated: check, open, stoppedDuring, again } = yield* underWay

        const resolving = (command: string) => ({
          resolveChecks: () => Effect.succeed({ checks: [{ name: 'database', command }] })
        })

        const verification = checkedWork(repository, [])
        yield* stoppedDuring('database', verification, resolving(check.command))
        yield* here.forgetContainers
        yield* open

        expect(yield* Effect.flip(again(verification, resolving(onPostgres.command)))).toEqual(
          new CheckEnvironmentLost({ reason: 'the Postgres of its checks is gone' })
        )
        expect(here.removed).toEqual(['environment-1'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live("leave the Environment's Docker as a pipeline check found it", () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { here, gated: check, open, stoppedDuring, again } = yield* underWay
        const list = 'docker ps'

        const checks = [
          { name: 'keeps', command: 'docker create container kept' },
          {
            name: 'gated',
            command: `${list}; docker create container left; ${check.command}; exit 1`,
            pipeline: true
          }
        ]

        const verification = checkedWork(repository, checks)
        yield* stoppedDuring('gated', verification)
        yield* open
        const { evidence } = yield* again(verification)

        const pipelineOutput = (tree: NonNullable<typeof evidence>['head'] | undefined) =>
          tree?.checks.find(({ name }) => name === 'gated')?.outputTail

        expect(pipelineOutput(evidence?.head)).toBe('kept\nbegun\ndone\n')
        expect(pipelineOutput(evidence?.baseline)).not.toContain('left')
        const calls = yield* here.dockerCalls
        expect(calls.filter(call => call.startsWith('rm ')).every(call => call.endsWith(' left'))).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('start over when they may now reach less', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { here, gated: check, open, names, stoppedDuring, again } = yield* underWay
        const verification = checkedWork(repository, [check])
        yield* stoppedDuring('gated', verification)
        yield* open
        yield* again({ ...verification, blockedHosts: [{ host: 'nodejs.org', level: 'team' }] })

        expect(names().slice(0, 4)).toEqual(['@setup', 'gated', '@setup', 'gated'])
        expect(names()).toHaveLength(6)
        expect(here.removed).toEqual(['environment-1', 'environment-2'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('are held to the newest list of hosts when they are taken up', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const { here, gated: check, open, stoppedDuring, again } = yield* underWay
        const verification = { ...checkedWork(repository, [check]), hosts: ['listed.example'] }
        yield* stoppedDuring('gated', verification)
        const madeWith = here.memory.spec('environment-1')?.network
        // As when a change was applied that Kitman took back while no Runner followed the list.
        yield* here.engine.setNetwork('environment-1', { allowed: ['since-removed.example'], blocked: [] })
        yield* open
        const applied: EnvironmentNetwork[] = []

        const engine: EngineValue = {
          ...here.engine,
          setNetwork: (environment, network) =>
            Effect.andThen(
              Effect.sync(() => applied.push(network)),
              here.engine.setNetwork(environment, network)
            )
        }

        yield* again(verification, { sandbox: inVm(engine) })

        expect(madeWith?.allowed).toContain('listed.example')
        expect(applied).toEqual([madeWith])
        expect(here.removed).toEqual(['environment-1'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('start over when their repository no longer lists a private host', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin({
          main: declaringCommands({}, [{ host: '10.0.0.4:5432', private: true }]),
          feature: {}
        })

        const { here, gated: check, open, stoppedDuring, again } = yield* underWay
        const options: Options = { resolveChecks: ({ checks }) => Effect.succeed({ checks }) }
        const verification = checkedWork(repository, [check])
        yield* stoppedDuring('gated', verification, options)
        yield* repository.git('checkout', '--quiet', 'main')
        yield* repository.git('rm', '--quiet', 'kitman.config.ts')
        yield* repository.git('commit', '--quiet', '-m', 'unlisted')
        yield* open
        yield* again(verification, options)

        expect(here.removed).toEqual(['environment-1', 'environment-2'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )
  })

  describe('that need Postgres or Docker', () => {
    const onPostgres = { name: 'database', command: 'printf %s "$POSTGRES_URL"' }

    /** Verifies as a Runner whose own Docker no check may reach: each use of it is recorded, and fails. */
    const verifyingApart = Effect.fnUntraced(function* (options: Options, verification: VerificationWorkUnit) {
      const fs = yield* FileSystem.FileSystem
      const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-machine-' })
      yield* fs.writeFileString(`${bin}/docker`, `#!/bin/sh\necho "$*" >>"${bin}/used"\nexit 1\n`)
      yield* fs.chmod(`${bin}/docker`, 0o755)
      vi.stubEnv('PATH', `${bin}:${yield* Config.String('PATH')}`)

      const outcome = yield* Effect.result(
        verifying(
          {
            postgres: dockerCheckPostgres('runner-1', 'replica-1'),
            docker: dockerCheckDaemon({ runnerId: 'runner-1', replicaId: 'replica-1', image, registryImage: image }),
            ...options
          },
          verification
        )
      ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())))

      return { outcome, machineDockerUsed: yield* fs.exists(`${bin}/used`) }
    })

    const resolving =
      (checks: VerificationWorkUnit['checks']): NonNullable<Options['resolveChecks']> =>
      () =>
        Effect.succeed({ checks })

    const withPostgres = {
      main: {
        'kitman.config.ts': `import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  checks: { database: 'true' },
  sandbox: { services: [{ kind: 'postgres', checks: ['database'] }] }
})
`
      },
      feature: {}
    }

    const completed = (outcome: Effect.Success<ReturnType<typeof verifyingApart>>['outcome']) =>
      Result.getOrThrow(outcome).evidence

    it.live("get a Postgres of each checkout's own from the Environment's Docker, and none of the machine's", () =>
      Effect.gen(function* () {
        const here = yield* engineRunningHere()

        const { outcome, machineDockerUsed } = yield* verifyingApart(
          { sandbox: inVm(here.engine), resolveChecks: resolving([onPostgres, passing]) },
          checkedWork(yield* checkedOrigin(withPostgres), [])
        )

        const evidence = completed(outcome)
        const url = (port: number) => new RegExp(`^postgres://kitman:.*@127\\.0\\.0\\.1:${port}/kitman$`, 'u')
        expect(evidence?.head.checks).toMatchObject([{ outputTail: expect.stringMatching(url(40_001)) }, {}])
        expect(evidence?.baseline?.checks).toMatchObject([{ outputTail: expect.stringMatching(url(40_002)) }, {}])
        expect(machineDockerUsed).toBe(false)

        const calls = yield* here.dockerCalls
        const starts = calls.filter(call => /^(pull|run|rm) /u.test(call)).map(call => call.split(' ')[0])
        expect(starts).toEqual(['pull', 'run', 'rm', 'run', 'rm'])
        expect(calls.find(call => call.startsWith('pull '))).toContain(CheckPostgresImage)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('fail the Verification when their Postgres does not start, naming a registry that is not listed', () =>
      Effect.gen(function* () {
        let refuse: Effect.Effect<void> = Effect.void

        const here = yield* engineRunningHere({
          before: ({ command }) => Effect.suspend(() => (command[1] === 'pull' ? refuse : Effect.void))
        })

        refuse = here.memory.refuseHost('environment-1', { host: 'registry-1.docker.io', reason: 'blocked_by_team' })
        yield* here.refusePulls(refusal('registry-1.docker.io'))

        const { outcome, machineDockerUsed } = yield* verifyingApart(
          { sandbox: inVm(here.engine), resolveChecks: resolving([onPostgres]) },
          {
            ...checkedWork(yield* checkedOrigin(withPostgres), []),
            blockedHosts: [{ host: 'registry-1.docker.io', level: 'team' }]
          }
        )

        expect(Result.getOrThrow(outcome)).toMatchObject({
          status: 'failed',
          failureSummary: expect.stringMatching(
            /^The checks need a Postgres, which this Runner could not start: docker pull failed.*Docker was refused registry-1\.docker\.io.*network_host_refused: Kitman refused the connection to registry-1\.docker\.io: the Team blocks it/su
          ),
          hostCause: 'docker'
        })
        expect(machineDockerUsed).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('are lost, and none fails, when Egress stops under the pull of their Postgres', () =>
      Effect.gen(function* () {
        let stop: Effect.Effect<void> = Effect.void

        const here = yield* engineRunningHere({
          before: ({ command }) => Effect.suspend(() => (command[1] === 'pull' ? stop : Effect.void))
        })

        stop = here.memory.stopEgress
        yield* here.refusePulls(refusal('registry-1.docker.io'))

        const { outcome } = yield* verifyingApart(
          { sandbox: inVm(here.engine), resolveChecks: resolving([onPostgres]) },
          checkedWork(yield* checkedOrigin(withPostgres), [])
        )

        expect(outcome).toEqual(
          Result.fail(new CheckEnvironmentLost({ reason: 'its Egress stopped while it ran, and it failed' }))
        )
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live("leave the Environment's Docker as a pipeline check found it, for the baseline's", () =>
      Effect.gen(function* () {
        const here = yield* engineRunningHere()
        const kinds = ['container', 'network', 'volume', 'image']
        const make = (name: string) => kinds.map(kind => `docker create ${kind} ${name}`).join('; ')
        const list = 'docker ps; docker network ls; docker volume ls; docker image ls'

        const { outcome, machineDockerUsed } = yield* verifyingApart(
          {
            sandbox: inVm(here.engine),
            resolveChecks: resolving([
              { name: 'keeps', command: make('kept') },
              { name: 'pipeline', command: `${list}; ${make('left')}; exit 1`, pipeline: true }
            ])
          },
          checkedWork(yield* checkedOrigin(none), [])
        )

        const evidence = completed(outcome)

        const found = (tree: NonNullable<typeof evidence>['head'] | undefined) =>
          tree?.checks.find(({ name }) => name === 'pipeline')?.outputTail

        expect(found(evidence?.head)).toBe('kept\n'.repeat(4))
        expect(found(evidence?.baseline)).not.toContain('left')
        expect(machineDockerUsed).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('are lost, and none fails, when that Docker does not answer in time', () =>
      Effect.gen(function* () {
        const here = yield* engineRunningHere()

        const { outcome } = yield* verifyingApart(
          {
            sandbox: { ...inVm(here.engine), dockerReadyWithin: '1 second' },
            resolveChecks: resolving([
              { name: 'stops', command: 'docker stop' },
              { ...passing, pipeline: true }
            ])
          },
          checkedWork(yield* checkedOrigin(none), [])
        )

        expect(outcome).toEqual(
          Result.fail(
            new CheckEnvironmentLost({
              reason: 'its Docker did not answer within 1s: Cannot connect to the Docker daemon'
            })
          )
        )
        expect(here.removed).toHaveLength(1)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('say which registry a pull was refused, unless it is listed or the check passes', () =>
      Effect.gen(function* () {
        const here = yield* engineRunningHere()
        const pull = (host: string) => `echo '${refusal(host)}' >&2`
        const answered = (by: string) => `echo '${by}request to https://registry.example.test/v2/a: 403 Forbidden'`

        const outcome = yield* verifying(
          { sandbox: inVm(here.engine) },
          checkedWork(yield* checkedOrigin(none), [
            { name: 'unlisted', command: `${pull('registry.example.test')}; exit 1` },
            { name: 'listed', command: `${pull('mirror.example.test')}; exit 1` },
            { name: 'passes', command: pull('registry.example.test') },
            { name: 'answered', command: `${answered('unexpected status from HEAD ')}; exit 1` },
            { name: 'not Docker', command: `${answered('')}; exit 1` }
          ])
        )

        expect(outcome.evidence?.head.checks).toMatchObject([
          { outputTail: expect.stringMatching(/Docker was refused registry\.example\.test: .*`network`/u) },
          { outputTail: expect.not.stringContaining('Docker was refused') },
          { outputTail: expect.not.stringContaining('Docker was refused') },
          { outputTail: expect.stringContaining('Docker was refused registry.example.test: ') },
          { outputTail: expect.not.stringContaining('Docker was refused') }
        ])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )
  })

  describe('what cannot run in one yet', () => {
    const named = { ...passing, secrets: ['API_TOKEN'] }

    it.live('runs where the Runner runs without vm, as a command and checks that name Secrets do', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const here = yield* engineRunningHere()

        const resolved: ResolvedChecks = {
          checks: [named, sandboxed],
          secretValues: { API_TOKEN: 'value' },
          secretDestinations: { API_TOKEN: { scope: 'team', hosts: ['api.example.test'], version: 'v1' } }
        }

        const checked = yield* verifying(
          { sandbox: inVm(here.engine), resolveChecks: () => Effect.succeed(resolved) },
          checkedWork(repository, [])
        )

        const commanded = yield* verifying(
          { sandbox: inVm(here.engine) },
          { ...checkedWork(repository, []), command: { run: 'missing' } }
        )

        expect(checked.evidence?.head.checks).toMatchObject([
          { status: 'passed' },
          { status: 'passed', outputTail: '' }
        ])
        expect(commanded.evidence?.commanded).toEqual({ status: 'missing' })
        expect(here.memory.ran).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('is refused on a shared Runner with no other sandbox, never run on its host', () =>
      Effect.gen(function* () {
        const repository = yield* checkedOrigin(none)
        const here = yield* engineRunningHere()

        const nothing: VerificationSandbox = {
          backend: undefined,
          apiUrl: 'https://kitman.test',
          runner: { workRoot: '/nowhere', bundleCache: '/nowhere', kitmanConfigDir: '/nowhere', authStore: '/nowhere' }
        }

        const sandbox = inVm(here.engine, nothing)

        expect(yield* verifying({ sandbox }, checkedWork(repository, [named]))).toMatchObject({
          status: 'failed',
          hostCause: 'sandbox'
        })
        expect((yield* verifying({ sandbox }, checkedWork(repository, [passing]))).status).toBe('completed')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )
  })
})
