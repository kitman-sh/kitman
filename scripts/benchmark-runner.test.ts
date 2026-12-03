import { describe, expect, it } from 'bun:test'
import {
  allowedCpus,
  cgroupUsageSeconds,
  consumersByCommand,
  cpuIds,
  cpuList,
  failureLines,
  layerLines,
  loadAverage,
  loadLines,
  machineBusySeconds,
  missingScripts,
  printable,
  processKey,
  processSeconds,
  runnerFlags,
  liveThroughout,
  sampleProblems,
  takeNext,
  topConsumers
} from './benchmark-runner-measure'

describe('reading the kernel', () => {
  it('reads a cgroup cpu.stat as seconds, and nothing from one without usage', () => {
    expect(cgroupUsageSeconds('usage_usec 2500000\nuser_usec 2000000\nsystem_usec 500000\n')).toBe(2.5)
    expect(cgroupUsageSeconds('')).toBeUndefined()
  })

  it('reads the three load averages, and nothing from a broken read', () => {
    expect(loadAverage('28.17 52.57 72.51 3/2210 12345\n')).toEqual({ one: 28.17, five: 52.57, fifteen: 72.51 })
    expect(loadAverage('')).toBeUndefined()
  })

  it('counts busy CPU seconds from /proc/stat, leaving idle and iowait out', () => {
    // user nice system idle iowait irq softirq steal, at 100 ticks a second
    expect(machineBusySeconds('cpu  1000 100 400 5000 300 50 50 0 0 0\ncpu0 1 1 1 1 1 1 1 1 0 0\n')).toBe(16)
    expect(machineBusySeconds('')).toBeUndefined()
  })

  it("reads a process's comm, CPU seconds and start time", () => {
    const stat = '42 (bun test) S 1 42 42 0 -1 4194560 100 0 0 0 250 50 0 0 20 0 9 0 777 0 0'

    expect(processSeconds(stat)).toEqual({ command: 'bun test', seconds: 3, started: 777 })
  })
})

describe('CPU lists', () => {
  it('reads and writes kernel cpu lists', () => {
    expect(cpuIds('0-3,8,10-11\n')).toEqual([0, 1, 2, 3, 8, 10, 11])
    expect(cpuIds('3-1')).toBeUndefined()
    expect(cpuIds('0-99999999999')).toBeUndefined()
    expect(cpuIds('1e400')).toBeUndefined()
    expect(cpuList([0, 1, 2, 3, 8, 10, 11])).toBe('0-3,8,10-11')
  })

  it('takes a count as the first online CPUs, which need not be contiguous', () => {
    expect(allowedCpus('3', [0, 2, 4, 5])).toEqual([0, 2, 4])
  })

  it('keeps a list of online CPUs as it is', () => {
    expect(allowedCpus('0-1,4', [0, 1, 2, 4])).toEqual([0, 1, 4])
  })

  it('refuses more CPUs than are online, an offline one, or none', () => {
    expect(allowedCpus('5', [0, 1, 2, 3])).toBeUndefined()
    expect(allowedCpus('0-3', [0, 1, 2])).toBeUndefined()
    expect(allowedCpus('0', [0, 1])).toBeUndefined()
    expect(allowedCpus('eight', [0, 1])).toBeUndefined()
  })
})

describe('runnerFlags', () => {
  it('defaults to 8 Verifications and 8 StepAttempts at the pinned commit', () => {
    expect(runnerFlags([])).toMatchObject({
      verifications: 8,
      steps: 8,
      checks: ['typecheck', 'lint', 'test'],
      commit: '78ea2ffc2c26017b59fd23861660d22c1d9c33cb',
      verificationConcurrency: 'auto'
    })
    expect(runnerFlags([])).not.toHaveProperty('concurrency')
  })

  it('reads each flag', () => {
    expect(
      runnerFlags([
        '--verifications',
        '2',
        '--steps',
        '0',
        '--cpus',
        '8',
        '--checks',
        'test',
        '--commit',
        '78ea2ffc2',
        '--sample-every',
        '2',
        '--before',
        '4',
        '--session-mib',
        '1',
        '--concurrency',
        '4',
        '--verification-concurrency',
        '3'
      ])
    ).toMatchObject({
      verifications: 2,
      steps: 0,
      cpus: '8',
      checks: ['test'],
      commit: '78ea2ffc2',
      sampleEverySeconds: 2,
      beforeSeconds: 4,
      sessionMib: 1,
      concurrency: 4,
      verificationConcurrency: 3
    })
  })

  it('refuses an unknown flag, a bad number, a batch without Verifications or without checks', () => {
    expect(runnerFlags(['--fast'])).toEqual({ error: 'Unknown flag --fast' })
    expect(runnerFlags(['--steps', '-1'])).toEqual({ error: '--steps takes a whole number from 0' })
    expect(runnerFlags(['--verifications', '0'])).toEqual({ error: '--verifications takes a whole number from 1' })
    expect(runnerFlags(['--concurrency', '0'])).toEqual({ error: '--concurrency takes a whole number from 1' })
    expect(runnerFlags(['--concurrency', '40', '--steps', '0'])).toMatchObject({ concurrency: 40 })
    expect(runnerFlags(['--concurrency', '9007199254740992'])).toEqual({
      error: '--concurrency takes a whole number from 1'
    })
    expect(runnerFlags(['--verification-concurrency', '9007199254740992'])).toEqual({
      error: '--verification-concurrency takes auto or a whole number from 1'
    })
    expect(runnerFlags(['--verification-concurrency', '0'])).toEqual({
      error: '--verification-concurrency takes auto or a whole number from 1'
    })
    expect(runnerFlags(['--concurrency', '1.0000000000000001'])).toEqual({
      error: '--concurrency takes a whole number from 1'
    })
    expect(runnerFlags(['--verification-concurrency', '40.000000000000001'])).toEqual({
      error: '--verification-concurrency takes auto or a whole number from 1'
    })
    expect(runnerFlags(['--verification-concurrency', '40'])).toMatchObject({ verificationConcurrency: 40 })
    expect(runnerFlags(['--verification-concurrency', 'auto'])).toMatchObject({ verificationConcurrency: 'auto' })
    expect(runnerFlags(['--checks', ','])).toEqual({ error: '--checks takes at least one check' })
    expect(runnerFlags(['--checks', '--help'])).toEqual({ error: '--checks takes the names of package.json scripts' })
  })

  it("refuses a Runner concurrency the batch's StepAttempts would fill", () => {
    expect(runnerFlags(['--concurrency', '8'])).toEqual({
      error: '--concurrency must exceed --steps, or the StepAttempts take every slot and no Verification runs'
    })
    expect(runnerFlags(['--concurrency', '9'])).toMatchObject({ concurrency: 9, steps: 8 })
  })

  it('takes the next Work Unit, skipping Verifications for a claim that takes none', () => {
    const queue = [
      { kind: 'verification', id: 'v1' },
      { kind: 'agent_step', id: 's1' },
      { kind: 'verification', id: 'v2' }
    ]

    expect(takeNext(queue, false)).toEqual({ kind: 'agent_step', id: 's1' })
    expect(takeNext(queue, false)).toBeUndefined()
    expect(takeNext(queue, true)).toEqual({ kind: 'verification', id: 'v1' })
    expect(queue).toEqual([{ kind: 'verification', id: 'v2' }])
  })

  it('names the checks a package.json has no script for', () => {
    expect(missingScripts(['test', 'lint'], ['test', 'lint'])).toEqual([])
    expect(missingScripts(['test', 'lint'], ['test', 'typecheck'])).toEqual(['typecheck'])
  })
})

describe('the report', () => {
  it('lists load samples with the cores busy in each', () => {
    expect(loadLines([{ atSeconds: 10, load: { one: 9.5, five: 4.25, fifteen: 2 }, busyCores: 11.234 }])).toEqual([
      '   at_s   load_1   load_5  load_15  busy_cores',
      '     10     9.50     4.25     2.00       11.23'
    ])
  })

  it('splits CPU seconds by layer, with what nothing measured as other', () => {
    const lines = layerLines({ checks: 300, runner: 20, agents: 5, machine: 400 }, 100)

    expect(lines).toEqual([
      'layer                         cpu_s  share  avg_cores',
      'checks                        300.0  75.0%       3.00',
      'runner                         20.0   5.0%       0.20',
      'fake harnesses                  5.0   1.3%       0.05',
      'other on the machine           75.0  18.8%       0.75',
      'machine                       400.0 100.0%       4.00'
    ])
  })

  it('names the processes that spent most between two reads of /proc, a reused pid as a new process', () => {
    const before = new Map([
      [processKey(1, 100), { command: 'bun', seconds: 10 }],
      [processKey(2, 100), { command: 'claude', seconds: 1 }],
      [processKey(3, 100), { command: 'old', seconds: 50 }]
    ])

    const after = new Map([
      [processKey(1, 100), { command: 'bun', seconds: 12 }],
      [processKey(2, 100), { command: 'claude', seconds: 1.5 }],
      [processKey(3, 900), { command: 'tsgo', seconds: 4 }]
    ])

    expect(topConsumers(before, after, 2)).toEqual([
      { pid: 3, command: 'tsgo', seconds: 4 },
      { pid: 1, command: 'bun', seconds: 2 }
    ])
  })
})

describe('the biggest consumers in the batch', () => {
  it('makes text another process controls printable', () => {
    expect(printable('evil\u001b[2J')).toBe('evil?[2J')
    expect(printable('a\nb\u0007')).toBe('a?b?')
  })

  it('adds up what each command spent during the batch, most first', () => {
    expect(
      consumersByCommand(
        [
          { command: 'tsgo', from: 0, to: 30 },
          { command: 'tsgo', from: 0, to: 12 },
          { command: 'bun', from: 100, to: 105 },
          { command: 'idle', from: 3, to: 3 }
        ],
        5
      )
    ).toEqual([
      { command: 'tsgo', seconds: 42, processes: 2 },
      { command: 'bun', seconds: 5, processes: 1 }
    ])
  })
})

describe('failureLines', () => {
  it("names the failed tests a check's evidence holds", () => {
    expect(
      failureLines(
        { outputTail: 'Tests  2 failed', tests: { failedTests: ['a.test.ts > waits', 'b.test.ts > ends'] } },
        1
      )
    ).toEqual(['a.test.ts > waits', 'and 1 more failed tests'])
  })

  it('keeps the lines that name a failure, then the last lines, without colour codes, when it names no test', () => {
    const tail = [
      ' ✓ passes',
      ' \u001b[31mFAIL\u001b[39m packages/a/src/a.test.ts > waits',
      '(fail) b > times out [5001.00ms]',
      ' ✓ also passes',
      '',
      ' Test Files  1 failed | 9 passed',
      '      Tests  2 failed | 90 passed'
    ].join('\n')

    expect(failureLines({ outputTail: tail, tests: {} })).toEqual([
      'FAIL packages/a/src/a.test.ts > waits',
      '(fail) b > times out [5001.00ms]',
      'Test Files  1 failed | 9 passed',
      'Tests  2 failed | 90 passed'
    ])
  })

  it('keeps a line a glyph marks as failed, with the glyph made printable', () => {
    expect(failureLines({ outputTail: ['× c > breaks', 'ok', 'Tests  1 failed', 'done'].join('\n') })).toEqual([
      '? c > breaks',
      'Tests  1 failed',
      'done'
    ])
  })
})

describe('sampleProblems', () => {
  const ran = { status: 'completed', checks: ['lint', 'test'] }

  it('takes a Verification whose checks ran and failed, and Harnesses live throughout, as valid', () => {
    expect(
      sampleProblems({
        checks: ['lint', 'test'],
        verifications: [{ id: 'verification-1', outcome: ran }],
        steps: [
          { id: 'step-1', readyAt: 3, endedAt: 120 },
          { id: 'step-2', readyAt: 4 }
        ],
        windowSeconds: 100
      })
    ).toEqual([])
  })

  it('names a Verification that ran no checks, missed one, or ended without an outcome', () => {
    expect(
      sampleProblems({
        checks: ['lint', 'test'],
        verifications: [
          { id: 'verification-1', outcome: { status: 'failed', failureSummary: 'bun install failed' } },
          { id: 'verification-2', outcome: { status: 'completed', checks: ['lint'] } },
          { id: 'verification-3' }
        ],
        steps: [],
        windowSeconds: 100
      })
    ).toEqual([
      'verification-1 failed before its checks ran: bun install failed',
      'verification-2 did not run test',
      'verification-3 ended without an outcome'
    ])
  })

  it('names a StepAttempt whose Harness never started or stopped before the last Verification', () => {
    expect(
      sampleProblems({
        checks: ['test'],
        verifications: [{ id: 'verification-1', outcome: { status: 'completed', checks: ['test'] } }],
        steps: [
          { id: 'step-1', endedAt: 2, endedBecause: 'its Harness exited with 1' },
          { id: 'step-2', readyAt: 3, endedAt: 40, endedBecause: 'its Harness exited with 137' }
        ],
        windowSeconds: 100
      })
    ).toEqual([
      "step-1's Harness never started: its Harness exited with 1",
      'step-2 ended at 40 s, before the last Verification: its Harness exited with 137'
    ])
  })

  it('names a StepAttempt whose Harness became ready only after the last Verification', () => {
    const steps = [
      { id: 'step-1', readyAt: 3 },
      { id: 'step-2', readyAt: 130 }
    ]

    expect(
      sampleProblems({
        checks: ['test'],
        verifications: [{ id: 'verification-1', outcome: { status: 'completed', checks: ['test'] } }],
        steps,
        windowSeconds: 100
      })
    ).toEqual(['step-2 became ready at 130 s, after the last Verification'])
    expect(steps.map(step => liveThroughout(step, 100))).toEqual([true, false])
  })
})
