import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import { environmentBudget } from '@kitman/agent-runtime/environment-memory'
import { budgetWithMemory } from '@kitman/agent-runtime/resource-budget'
import * as Effect from 'effect/Effect'
import { checkedWork, defaultBudget, verifications } from './environment-checks.test-support'
import { dockerObstacle, realEngineTests } from './environments.test-support'

const gib = 1024 ** 3

const machineMemoryBytes = 32 * gib

const twoGib = budgetWithMemory(defaultBudget, 2 * gib)

const needs3Gib = `perl -e 'my @held; push @held, "x" x 1048576 for 1..3072; print scalar @held'`

/** Fills 64 MiB of a container that may have no more, and exits as it does once the kernel ended it for that. */
const fillsItsContainer = `(cd / && tar -chf - usr/bin/dash lib*/ld-linux-* lib/*-linux-gnu/libc.so.6) | docker import - tools >/dev/null
docker run --rm --network=none --memory=64m --memory-swap=64m tools /usr/bin/dash -c 'held=xxxxxxxx; while :; do held=$held$held; done'
ended=$?
dmesg | grep -c 'Memory cgroup out of memory: Killed process'
exit $ended`

realEngineTests(it => {
  it.effect(
    'passes a check that needs 3 GiB on its second attempt, after an Environment of 2 GiB, with no failed evidence',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify, left, sizes } = yield* verifications

        const work = checkedWork(yield* checkedOrigin({ main: {}, feature: {} }), [
          { name: 'heavy', command: needs3Gib }
        ])

        const attempt = (expectedMemoryMib?: number) =>
          verify(work, { environmentBudget: environmentBudget(twoGib, { expectedMemoryMib, machineMemoryBytes }) })

        const first = yield* attempt()

        expect(first).toEqual({
          status: 'failed',
          failureSummary: 'Check "heavy" ran out of memory with 2 GiB',
          outOfMemory: { work: { kind: 'check', check: 'heavy' }, memoryMib: 2048 }
        })
        expect(yield* left).toEqual([])

        const second = yield* attempt(2 * (first.outOfMemory?.memoryMib ?? 0))

        expect(second.evidence?.head.checks).toMatchObject([
          { name: 'heavy', status: 'passed', exitCode: 0, outputTail: '3072' }
        ])
        expect(yield* left).toEqual([])
        yield* Effect.sleep('3 seconds')

        const heavy = sizes.filter(size => size.work.kind === 'check')

        expect(heavy[0]).toMatchObject({ work: { check: 'heavy' }, outOfMemoryMib: 2048 })
        expect(heavy.slice(1).every(size => size.outOfMemoryMib === undefined)).toBe(true)
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 400_000 }
  )

  it.effect(
    "takes a container that hits its own limit for the check's own failure",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify } = yield* verifications

        const outcome = yield* verify(
          checkedWork(yield* checkedOrigin({ main: {}, feature: {} }), [
            { name: 'limited', command: fillsItsContainer }
          ])
        )

        expect(outcome).not.toHaveProperty('outOfMemory')
        expect(outcome.evidence?.head.checks).toMatchObject([
          { name: 'limited', status: 'failed', exitCode: 137, outputTail: expect.stringMatching(/^[1-9]\d*\n$/mu) }
        ])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 400_000 }
  )
})
