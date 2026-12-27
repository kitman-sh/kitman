import { describe, expect, it } from 'bun:test'
import type { VerificationWorkUnit, WorkUnitOutcome } from '@kitman/core'
import * as Effect from 'effect/Effect'
import {
  bunMismatch,
  type ComparedCheck,
  comparisonJson,
  compareSetups,
  environmentsFlags,
  firstDifferences,
  inUseMemoryMib,
  otherCores,
  reportLines,
  type Setup,
  type Watched
} from './benchmark-environments-compare'

type Ran = { readonly ms: number; readonly exitCode?: number; readonly output?: string; readonly failed?: string[] }

const check = (name: string): ComparedCheck => ({ repository: 'demo', name, command: `bun run ${name}` })

const outcome = (work: VerificationWorkUnit, { ms, exitCode = 0, output = '', failed }: Ran): WorkUnitOutcome => ({
  status: 'completed',
  evidence: {
    head: {
      revision: 'a'.repeat(40),
      tree: 'b'.repeat(40),
      checks: work.checks.map(({ name, command }) => ({
        name,
        command,
        status: exitCode === 0 ? 'passed' : 'failed',
        exitCode,
        durationMs: ms,
        outputTail: output,
        ...(failed === undefined
          ? undefined
          : {
              tests: {
                reports: 1,
                passed: 1,
                failed: failed.length,
                skipped: 0,
                skippedTests: [],
                ranDigests: [],
                failedTests: failed
              }
            })
      }))
    }
  }
})

const quiet: Watched = (_setup, run) => Effect.map(run, value => ({ value, problems: [], peakMemoryMib: 100 }))

/** Compares `names` with executors that answer what `ran` says of a check in a setup, the sample counted from 0. */
const compared = (
  names: readonly string[],
  ran: (setup: Setup, name: string, sample: number) => Ran | WorkUnitOutcome,
  options: {
    readonly watched?: Watched
    readonly rounds?: number
    readonly retakes?: number
    readonly said?: (line: string) => Effect.Effect<void>
  } = {}
) => {
  const order: string[] = []
  const taken = new Map<string, number>()

  const executor = (setup: Setup) => (work: VerificationWorkUnit) =>
    Effect.sync(() => {
      const name = work.checks[0]?.name ?? ''
      const key = `${setup} ${name}`
      const sample = taken.get(key) ?? 0
      taken.set(key, sample + 1)
      order.push(key)
      const answer = ran(setup, name, sample)

      return 'ms' in answer ? outcome(work, answer) : answer
    })

  return Effect.map(
    compareSetups({
      checks: names.map(check),
      rounds: options.rounds ?? 3,
      retakes: options.retakes ?? 0,
      executors: { sandbox: executor('sandbox'), vm: executor('vm') },
      workOf: ({ name, command }, id) => ({
        kind: 'verification',
        resourceClass: 'compute',
        id,
        workspaceId: 'workspace-1',
        teamId: 'team-1',
        runId: id,
        stepKey: 'verify',
        lease: {
          leaseOwnerId: 'runner-1',
          runnerReplicaId: 'replica-1',
          leaseId: 'lease-1',
          attempt: 1,
          fencingToken: '1',
          capacitySlot: 'slot-1',
          leaseExpiresAt: '2999-01-01T00:00:00.000Z',
          lastHeartbeatAt: '2999-01-01T00:00:00.000Z'
        },
        repoBinding: {
          id: 'repo-1',
          provider: 'github',
          host: 'github.com',
          owner: 'kitman',
          name: 'demo',
          repositoryUrl: '/nowhere',
          defaultTargetBranch: 'main'
        },
        revision: 'a'.repeat(40),
        checks: [{ name, command }]
      }),
      watched: options.watched ?? quiet,
      said: options.said ?? (() => Effect.void)
    }),
    comparison => ({ comparison, order })
  )
}

const timed = (sandbox: number, vm: number) => (setup: Setup) => ({ ms: setup === 'vm' ? vm : sandbox })

describe('the verdict', () => {
  it('passes at a ratio of 1.3 and fails at 1.31', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const at = yield* compared(['lint'], timed(10_000, 13_000))
        const over = yield* compared(['lint'], timed(10_000, 13_100))

        expect(at.comparison).toMatchObject({ verdict: 'pass', ratio: 1.3 })
        expect(over.comparison).toMatchObject({ verdict: 'fail', ratio: 1.31 })
      })
    ))

  it('judges the total, so a slow short check does not fail it alone', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { comparison } = yield* compared(['lint', 'test'], (setup, name) =>
          name === 'lint' ? { ms: setup === 'vm' ? 2000 : 1000 } : { ms: setup === 'vm' ? 99_000 : 99_000 }
        )

        expect(comparison.checks.map(({ ratio }) => ratio)).toEqual([2, 1])
        expect(comparison.verdict).toBe('pass')
      })
    ))

  it('takes the median, so one slow sample does not decide', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { comparison } = yield* compared(['lint'], (setup, _name, sample) => ({
          ms: setup === 'vm' && sample === 1 ? 90_000 : 1000
        }))

        expect(comparison.checks[0]?.vm.checkMs).toBe(1000)
        expect(comparison.verdict).toBe('pass')
      })
    ))

  it('fails when one result differs, and names the check with the lines that differ', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { comparison } = yield* compared(['lint', 'test'], (setup, name) =>
          setup === 'vm' && name === 'test'
            ? { ms: 1000, exitCode: 1, output: 'start\nmake: not found\n', failed: ['builds it'] }
            : { ms: 1000, output: 'start\nok\n' }
        )

        expect(comparison.verdict).toBe('fail')
        expect(comparison.checks.map(({ agrees }) => agrees)).toEqual([true, false])

        const report = reportLines(comparison).join('\n')
        expect(report).toContain('demo test differs')
        expect(report).toContain('make: not found')
        expect(report).toContain('builds it')
        expect(report).not.toContain('demo lint differs')
      })
    ))

  it('fails when a check fails once in one setup only', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { comparison } = yield* compared(['test'], (setup, _name, sample) =>
          setup === 'vm' && sample === 2 ? { ms: 1000, exitCode: 1 } : { ms: 1000 }
        )

        expect(comparison.verdict).toBe('fail')
      })
    ))

  it('agrees when a check fails the same way in both, and not when other tests fail', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const same = yield* compared(['test'], () => ({ ms: 1000, exitCode: 1, failed: ['b', 'a'] }))

        const other = yield* compared(['test'], setup => ({
          ms: 1000,
          exitCode: 1,
          failed: [setup === 'vm' ? 'a' : 'b']
        }))

        expect(same.comparison.verdict).toBe('pass')
        expect(other.comparison.verdict).toBe('fail')
      })
    ))
})

describe('the samples', () => {
  it('takes each check in both setups in turn, the other one first each round', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { order } = yield* compared(['lint'], timed(1000, 1000), { rounds: 3 })

        expect(order).toEqual(['sandbox lint', 'vm lint', 'vm lint', 'sandbox lint', 'sandbox lint', 'vm lint'])
      })
    ))

  it('counts what a Verification took beside its check as setup', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { comparison } = yield* compared(['lint'], timed(0, 0), {
          watched: (_setup, run) =>
            Effect.map(run, ran => ({ value: { ...ran, wallMs: 5000 }, problems: [], peakMemoryMib: 100 }))
        })

        expect(comparison.checks[0]?.vm).toMatchObject({ checkMs: 0, setupMs: 5000, peakMemoryMib: 100 })
      })
    ))

  it('gives no verdict when other work loaded the machine every time', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { comparison } = yield* compared(['lint'], timed(1000, 1000), {
          retakes: 1,
          watched: (setup, run) =>
            Effect.map(run, value => ({ value, problems: setup === 'vm' ? ['other work used 9.0 cores'] : [] }))
        })

        expect(comparison.verdict).toBe('invalid')
        expect(comparison.problems.join('\n')).toContain('other work used 9.0 cores')
        expect(comparisonJson(comparison)).toMatchObject({ valid: 0, verdict: 'invalid' })
      })
    ))

  it('takes a sample again that was not valid, and leaves its numbers out', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        let seen = 0

        const { comparison, order } = yield* compared(
          ['lint'],
          (_setup, _name, sample) => ({ ms: sample === 0 ? 50_000 : 1000 }),
          {
            retakes: 1,
            watched: (_setup, run) =>
              Effect.map(run, value => ({ value, problems: (seen += 1) <= 2 ? ['other work used 9.0 cores'] : [] }))
          }
        )

        expect(comparison).toMatchObject({ verdict: 'invalid' })
        expect(order).toHaveLength(2)

        seen = 1

        const again = yield* compared(
          ['lint'],
          (setup, _name, sample) => ({ ms: setup === 'sandbox' && sample === 0 ? 50_000 : 1000 }),
          {
            retakes: 1,
            watched: (_setup, run) =>
              Effect.map(run, value => ({ value, problems: (seen += 1) <= 2 ? ['other work used 9.0 cores'] : [] }))
          }
        )

        expect(again.comparison).toMatchObject({ verdict: 'pass', retaken: 1 })
        expect(again.comparison.checks[0]?.sandbox.checkMs).toBe(1000)
        expect(again.order).toHaveLength(7)
      })
    ))

  it('says of each sample how it went as it ends, with the tests that failed', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const lines: string[] = []

        yield* compared(['test'], () => ({ ms: 61_000, exitCode: 1, failed: ['a.test.ts > builds'] }), {
          said: line => Effect.sync(() => void lines.push(line))
        })

        expect(lines).toHaveLength(6)
        expect(lines[0]).toBe(
          'demo-test-sandbox-1: failed (exit 1, 1 failed tests) in 61.0 s, setup 0.0 s\n  a.test.ts > builds'
        )
      })
    ))

  it('gives no verdict on a Verification that ended before its check ran', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { comparison } = yield* compared(['lint'], setup =>
          setup === 'vm' ? { status: 'failed', failureSummary: 'the VM did not start' } : { ms: 1000 }
        )

        expect(comparison.verdict).toBe('invalid')
        expect(comparison.problems.join('\n')).toContain('the VM did not start')
      })
    ))
})

describe('differing output', () => {
  it('leaves out times, colours and order, and keeps what only one side said', () => {
    expect(
      firstDifferences(
        'b ok [12.50ms]\n\u001B[32ma ok\u001B[0m\nsame\n',
        'a ok\nb ok [900ms]\nsame\njq: not found\n',
        5
      )
    ).toEqual({ sandbox: [], vm: ['jq: not found'] })
  })

  it('gives the first lines alone', () => {
    expect(firstDifferences('', 'one\ntwo\nthree\n', 2)).toEqual({ sandbox: [], vm: ['one', 'two'] })
  })
})

describe('the setups', () => {
  it('names the two versions when Bun differs', () => {
    expect(bunMismatch({ sandbox: '1.5.0\n', vm: '1.5.0\n' })).toBeUndefined()
    expect(bunMismatch({ sandbox: '1.5.0\n', vm: '1.4.4\n' })).toContain('1.5.0 in the sandbox and 1.4.4 in the VM')
  })

  it("counts as other work what neither the benchmark nor the kernel's own threads used", () => {
    const from = { all: 100, own: 20 }

    expect(otherCores(from, { all: 200, own: 100 }, 10)).toBe(2)
    expect(otherCores(from, { all: 110, own: 31 }, 10)).toBe(0)
  })
})

describe('memory', () => {
  it('counts what processes hold, and not the file cache', () => {
    expect(inUseMemoryMib('anon 3145728\nfile 99999999\nshmem 1048576\n')).toBe(4)
    expect(inUseMemoryMib('')).toBeUndefined()
  })
})

describe('the arguments', () => {
  it('takes three rounds of every check by default, and no fewer', () => {
    expect(environmentsFlags([])).toMatchObject({ rounds: 3, computeConcurrency: 'auto' })
    expect(environmentsFlags(['--rounds', '5', '--checks', 'lint,test'])).toMatchObject({
      rounds: 5,
      checks: ['lint', 'test']
    })
    expect(environmentsFlags(['--rounds', '2'])).toEqual({ error: '--rounds takes a whole number from 3' })
    expect(environmentsFlags(['--rounds'])).toEqual({ error: '--rounds takes a value' })
    expect(environmentsFlags(['--nope', '1'])).toEqual({ error: 'Unknown flag --nope' })
  })
})

describe("the image of Kitman's own checks", () => {
  const read = (path: string) => Effect.promise(() => Bun.file(`${import.meta.dir}/../${path}`).text())

  it('has the Bun and the herdr-core that CI installs', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const image = yield* read('docker/environment/kitman-checks.Dockerfile')
        const ci = yield* read('.github/actions/platform/action.yml')
        const pinned = (text: string, pin: RegExp) => pin.exec(text)?.[1] ?? `no ${pin.source}`

        expect(pinned(image, /^FROM oven\/bun:([\d.]+)@sha256:[a-f0-9]{64} AS bun$/m)).toBe(
          pinned(ci, /bun-version: ([\d.]+)/)
        )
        expect(pinned(image, /HERDR_CORE_VERSION=(\S+)/)).toBe(pinned(ci, /HERDR_CORE_VERSION: (\S+)/))
        expect(pinned(image, /HERDR_CORE_SHA256=(\S+)/)).toBe(pinned(ci, /HERDR_CORE_SHA256: (\S+)/))
      })
    ))
})
