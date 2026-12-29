import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import { decodeJsonStringSync } from '@kitman/core/json'
import { resolvesKit, unlinkedWorkspace, unlinkOnce } from '@kitman/agent-runtime/unlinked-workspace.test-support'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schedule from 'effect/Schedule'
import { checkedWork, untimed, verifications } from './environment-checks.test-support'
import { EgressUnderTest, dockerObstacle, realEngineTests } from './environments.test-support'

realEngineTests(it => {
  it.effect(
    "runs a Verification's checks in an Environment of their own with the evidence srt gives them, and measures its setup and each check",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify, sizes, left } = yield* verifications

        const work = checkedWork(yield* checkedOrigin({ main: {}, feature: {} }), [
          // srt runs both at once. The paths it protects are mounts that go with whichever ends first, so one that is
          // over before the other has started takes them from it.
          { name: 'passes', command: 'sleep 2; cat app/VERSION' },
          { name: 'fails', command: 'sleep 2; echo broken >&2; exit 3' }
        ])

        const inVm = yield* verify(work)
        const inSrt = yield* verify(work, { in: 'srt' })

        expect(inVm.evidence?.head.checks).toMatchObject([
          { name: 'passes', status: 'passed', exitCode: 0 },
          { name: 'fails', status: 'failed', exitCode: 3, outputTail: 'broken\n' }
        ])
        expect(untimed(inVm)).toEqual(untimed(inSrt))
        expect(yield* left).toEqual([])

        yield* Effect.sync(() => sizes.length).pipe(
          Effect.repeat({ until: count => count === 6, schedule: Schedule.spaced('100 millis') }),
          Effect.timeout('20 seconds')
        )

        const sized = [{ kind: 'setup' }, { kind: 'check', check: 'passes' }, { kind: 'check', check: 'fails' }]
        expect(sizes.map(size => size.work)).toEqual([...sized, ...sized])

        for (const size of sizes) expect(size).toMatchObject({ workUnitId: work.id, repoBindingId: 'repo-1' })
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 300_000 }
  )

  it.effect(
    "gives a check in an Environment the tools only version files name and a clean checkout, and nothing of this machine's home directory",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const fs = yield* FileSystem.FileSystem
        const { verify } = yield* verifications

        const home = yield* fs.makeTempDirectoryScoped({
          directory: yield* Config.String('HOME'),
          prefix: '.kitman-test-'
        })

        yield* fs.writeFileString(`${home}/secret`, 'of this machine')

        const origin = yield* checkedOrigin({
          main: {},
          feature: { '.tool-versions': 'jq 1.8.2\nnode 26.15.1\n' }
        })

        const outcome = yield* verify(
          checkedWork(origin, [
            { name: 'tools', command: 'jq --version && node --version' },
            { name: 'clean', command: 'git status --porcelain && git rev-parse HEAD' },
            { name: 'home', command: `cat ${home}/secret` },
            { name: 'network', command: 'curl -sS --fail --max-time 10 https://unlisted.example.com' }
          ])
        )

        const refused = (yield* (yield* EgressUnderTest).log)
          .split('\n')
          .filter(line => line.includes('"unlisted.example.com"'))

        expect(outcome.failureSummary).toBeUndefined()
        expect(outcome.evidence?.head.checks).toMatchObject([
          { name: 'tools', status: 'passed', outputTail: 'jq-1.8.2\nv26.15.1\n' },
          { name: 'clean', status: 'passed', outputTail: `${origin.feature}\n` },
          { name: 'home', status: 'failed', outputTail: expect.stringContaining('No such file') },
          { name: 'network', status: 'failed' }
        ])
        expect(refused).not.toEqual([])

        for (const line of refused)
          expect(decodeJsonStringSync(line)).toMatchObject({
            event: 'egress_refused',
            host: 'unlisted.example.com',
            port: 443,
            reason: 'not_allowed'
          })
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )

  it.effect(
    "runs a Verification's next check after one that removes its files, on dependencies its Bun install left unlinked",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify } = yield* verifications

        const origin = yield* checkedOrigin({
          main: {},
          feature: { ...unlinkedWorkspace(unlinkOnce), '.tool-versions': 'bun 1.5.0\n' }
        })

        const outcome = yield* verify(
          checkedWork(origin, [
            { name: 'removes', command: 'rm -rf "$KITMAN_RUN_FILES_DIR"' },
            { name: 'closes', command: 'chmod 000 "$KITMAN_RUN_FILES_DIR"' },
            resolvesKit
          ])
        )

        expect(outcome.failureSummary).toBeUndefined()
        expect(outcome.evidence?.head.checks).toMatchObject([
          { name: 'removes', status: 'passed' },
          { name: 'closes', status: 'passed' },
          { name: 'resolves', status: 'passed' }
        ])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )

  it.effect(
    'measures two revisions in one Environment, with the metrics srt gives',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify, left } = yield* verifications
        const origin = yield* checkedOrigin({ main: {}, feature: {} })

        const work = {
          ...checkedWork(origin, []),
          measure: {
            base: 'origin/main',
            plan: {
              prepare: 'ls >files',
              command: `echo "{\\"files\\": $(wc -l <files)}"`,
              warmup: 1,
              metrics: [{ name: 'wall_ms', direction: 'lower', role: 'primary' }]
            },
            samples: 2,
            calibrate: true
          }
        } satisfies Parameters<typeof verify>[0]

        const inVm = yield* verify(work)
        const inSrt = yield* verify(work, { in: 'srt' })

        const side = (files: number, peak = {}) =>
          Array.from({ length: 2 }, () => ({
            files,
            wall_ms: expect.any(Number),
            cpu_ms: expect.any(Number),
            ...peak
          }))

        const peak = { peak_rss_kb: expect.any(Number) }

        expect(inVm.evidence).toEqual({
          head: { revision: origin.feature, tree: expect.any(String), checks: [] },
          measurement: { base: side(2, peak), head: side(3, peak), baseAgain: side(2, peak) }
        })
        expect(inSrt.evidence).toMatchObject(inVm.evidence === undefined ? {} : { head: inVm.evidence.head })
        // This machine may have no `time` program.
        expect(inSrt.evidence?.measurement).toMatchObject({ base: side(2), head: side(3), baseAgain: side(2) })
        expect(yield* left).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 300_000 }
  )
})
