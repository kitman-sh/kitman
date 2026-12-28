import * as BunServices from '@effect/platform-bun/BunServices'
import { systemProcessTable } from '@kitman/agent-runtime/step-processes'
import { runLocalChecks } from '@kitman/agent-runtime/verification-executor'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Schedule from 'effect/Schedule'

const isRegistry = ({ command }: { readonly command: string }) => command.includes('fixtures/npm-registry.ts')

describe('a check whose test process is killed', () => {
  it.live(
    'ends the npm registry fixture with its test process, and every process the check started with the check',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const table = yield* systemProcessTable
        const checkout = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-killed-test-' })
        const started = path.join(checkout, 'started')
        const release = path.join(checkout, 'release')
        const log = path.join(checkout, 'holder.log')
        const holder = path.resolve(import.meta.dirname, '../fixtures/npm-registry-holder.ts')
        const marker = { name: 'KITMAN_TEST_CHECK', value: path.basename(checkout) }
        const startedByCheck = table.marked(marker)

        yield* Effect.addFinalizer(() =>
          Effect.flatMap(startedByCheck, left =>
            Effect.forEach(left, ({ pid }) => table.signal(pid, 'SIGKILL'), { discard: true })
          )
        )

        // The log takes the holder's output, as Vitest takes its workers', so nothing it leaves holds the check's own.
        const command = [
          `${marker.name}='${marker.value}' bun '${holder}' '${started}' >'${log}' 2>&1 &`,
          `until [ -e '${release}' ]; do sleep 0.05; done`
        ].join('\n')

        const check = yield* runLocalChecks({
          checkout,
          checks: [{ name: 'test', command }],
          setup: undefined,
          network: { hosts: [], privateHosts: [] },
          secrets: {},
          repositoryHost: undefined
        }).pipe(Effect.forkScoped)

        const testProcess = Number(
          yield* fs.readFileString(started).pipe(Effect.retry({ schedule: Schedule.spaced('50 millis'), times: 600 }))
        )

        expect((yield* startedByCheck).filter(isRegistry)).toHaveLength(1)

        yield* table.signal(testProcess, 'SIGKILL')

        // Read while the check still runs, so ending the check's processes cannot stand in for the fixture exiting.
        const registriesAfterTest = yield* Effect.map(startedByCheck, left => left.filter(isRegistry)).pipe(
          Effect.repeat({ until: left => left.length === 0, schedule: Schedule.spaced('100 millis'), times: 100 })
        )

        yield* fs.writeFileString(release, '')

        expect(yield* Fiber.join(check)).toMatchObject([{ name: 'test', status: 'passed' }])

        const commandsOf = (processes: readonly { readonly command: string }[]) =>
          processes.map(({ command: left }) => left)

        expect({
          registriesAfterTest: commandsOf(registriesAfterTest),
          processesAfterCheck: commandsOf(yield* startedByCheck)
        }).toEqual({ registriesAfterTest: [], processesAfterCheck: [] })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    90_000
  )
})
