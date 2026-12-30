import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import { readCommandOutput } from '@kitman/agent-runtime/environment/engine-suite.test-support'
import { Engine } from '@kitman/agent-runtime/environment/engine'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { agentStepsOn, agentWork, edits, keptCheckpoints, runsInShell, submitsOutput } from './agent-steps.test-support'
import { dockerObstacle, realEngineTests } from './environments.test-support'

const needs6Gib = `perl -e 'sleep 3; my @held; push @held, "x" x 1048576 for 1..6144'`

/** Fills the VM until its kernel ends Claude Code, which it is told to end first. */
const endsHarness = `pid=$(grep -lx claude /proc/[0-9]*/comm | cut -d/ -f3 | sort -n | head -n 1)
[ -n "$pid" ] || { cat /proc/[0-9]*/comm; exit 3; }
echo 1000 >"/proc/$pid/oom_score_adj" || exit 4
exec perl -e 'my @held; push @held, "x" x 1048576 while kill 0, $ARGV[0]' "$pid"`

realEngineTests(it => {
  it.effect(
    'goes on after a command that ran out of memory, and with its edits in twice the memory once its Harness did',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { run, engine, runnerId } = yield* agentStepsOn
        const origin = yield* checkedOrigin({ main: {}, feature: {} })
        const work = agentWork(origin)
        const { checkpoints, last } = keptCheckpoints()
        const sizes: (number | undefined)[] = []

        const noteSize = Effect.gen(function* () {
          const [environment] = yield* engine.list({ runnerId, kind: 'agent' })
          sizes.push(environment?.memoryMib)
        }).pipe(Effect.orDie)

        const first = yield* run(work, {
          checkpoints,
          calls: [
            ...edits('feature.txt', 'new', 'edited'),
            runsInShell(needs6Gib),
            runsInShell('echo goes on >after.txt'),
            runsInShell('true')
          ],
          before: (call, environment) =>
            call === 4
              ? Effect.andThen(
                  noteSize,
                  Effect.gen(function* () {
                    const ending = yield* engine.run(environment, { command: ['sh', '-c', endsHarness] })
                    const ended = yield* readCommandOutput(ending)
                    expect(ended).toMatchObject({ exit: { exitCode: 0 } })
                  }).pipe(Effect.provideService(Engine, engine), Effect.orDie)
                ).pipe(Effect.andThen(Effect.sleep('10 seconds')))
              : Effect.void
        })

        expect(first.entries).toContainEqual({
          kind: 'command_out_of_memory',
          command: expect.stringContaining('perl -e'),
          memoryMib: 2048
        })
        expect(first.outcome).toEqual(Exit.fail(expect.objectContaining({ opened: true, outOfMemoryMib: 2048 })))
        expect(yield* origin.branches).not.toContain('worked')
        expect(yield* origin.changed(last()?.revision ?? '')).toEqual(['A\tafter.txt', 'M\tfeature.txt'])
        expect(yield* engine.list({ runnerId })).toEqual([])

        const resumed = yield* run(work, {
          checkpoints,
          expectedMemoryMib: 4096,
          calls: [runsInShell('cat feature.txt after.txt'), submitsOutput],
          before: call => (call === 0 ? noteSize : Effect.void)
        })

        expect(sizes).toEqual([2048, 4096])
        expect(resumed.outcome).toEqual(Exit.succeed(expect.objectContaining({ status: 'completed' })))
        expect(resumed.entries).toContainEqual({ kind: 'lifecycle', state: 'resumed' })
        expect(resumed.toolOutputs[0]).toMatch(/edited\\ngoes on/u)
        expect(yield* origin.changed('worked')).toEqual(['A\tafter.txt', 'M\tfeature.txt'])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )
})
