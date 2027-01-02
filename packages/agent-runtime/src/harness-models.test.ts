import { describe, expect, it } from '@effect/vitest'
import { MaxHarnessModels } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { BunServices } from '@effect/platform-bun'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Predicate from 'effect/Predicate'
import * as Redacted from 'effect/Redacted'
import * as TestClock from 'effect/testing/TestClock'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import {
  createHarnessModelsCache,
  parseAgyModels,
  parseContextWindowTokens,
  parsePiModels,
  probeHarnessModels
} from './harness-models'

const isStandardCommand = Predicate.isTagged('StandardCommand')

const spawnerLayer = (
  handler: (
    command: string,
    args: readonly string[],
    real: ChildProcessSpawner.ChildProcessSpawner['Service']
  ) => ReturnType<ChildProcessSpawner.ChildProcessSpawner['Service']['spawn']>
) =>
  Effect.gen(function* () {
    const real = yield* ChildProcessSpawner.ChildProcessSpawner

    return ChildProcessSpawner.make(cmd => {
      if (!isStandardCommand(cmd)) return real.spawn(cmd)

      const args = cmd.args.map(arg => (RuntimeType.isString(arg) ? arg : Redacted.value(arg)))

      return handler(cmd.command, args, real)
    })
  })

describe('harness-models parsers', () => {
  it('parses agy models tab-separated lines, skips Fetching lines, dedupes, and caps at 500', () => {
    const output = [
      'Fetching available models...',
      'Fetching models',
      '',
      'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
      'claude-opus-4-6\tClaude Opus 4.6',
      'gemini-4-neon-medium\tDuplicate Ignored',
      'not-a-tab-line',
      'bare-id\t   ',
      `${'x'.repeat(201)}\tToo Long Id`,
      '\tMissing Id'
    ].join('\n')

    expect(parseAgyModels(output)).toEqual([
      { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
      { id: 'claude-opus-4-6', label: 'Claude Opus 4.6' },
      { id: 'bare-id' }
    ])

    const many = Array.from({ length: MaxHarnessModels + 25 }, (_, i) => `model-${i}\tModel ${i}`).join('\n')
    const parsed = parseAgyModels(many)

    expect(parsed).toHaveLength(MaxHarnessModels)
    expect(parsed[0]).toEqual({ id: 'model-0', label: 'Model 0' })
    expect(parsed[MaxHarnessModels - 1]).toEqual({
      id: `model-${MaxHarnessModels - 1}`,
      label: `Model ${MaxHarnessModels - 1}`
    })

    expect(parseAgyModels('Fetching...\nno tabs here\n')).toEqual([])
  })

  it('parses pi --list-models table rows with K/M suffixes, skips extension errors, dedupes, and caps at 500', () => {
    const output = [
      '[extension] Failed to load /home/user/.pi/ext/broken.ts: SyntaxError',
      'Error loading extension foo bar baz',
      'provider   model                  context  max-out  thinking  images',
      '---------  ---------------------  -------  -------  --------  ------',
      'anthropic  claude-opus-4-6        200K     32K      yes       yes',
      'google     gemini-2.5-pro         1M       64K      yes       yes',
      'openai     gpt-5-mini             128000   16K      yes       no',
      'custom     big-ctx                1.5M     32K      no        no',
      'anthropic  claude-opus-4-6        200K     32K      yes       yes',
      'openai     no-context-na          n/a      16K      yes       no',
      'openai     no-context-dash        -        16K      yes       no',
      `openai     ${'m'.repeat(200)}   128K`,
      'Warning: extension skipped due to missing dep',
      'only-two columns'
    ].join('\n')

    expect(parsePiModels(output)).toEqual([
      { id: 'anthropic/claude-opus-4-6', contextWindow: 200_000 },
      { id: 'google/gemini-2.5-pro', contextWindow: 1_000_000 },
      { id: 'openai/gpt-5-mini', contextWindow: 128_000 },
      { id: 'custom/big-ctx', contextWindow: 1_500_000 },
      { id: 'openai/no-context-na' },
      { id: 'openai/no-context-dash' }
    ])

    const many = Array.from({ length: MaxHarnessModels + 10 }, (_, i) => `openai  model-${i}  128K`).join('\n')

    expect(parsePiModels(many)).toHaveLength(MaxHarnessModels)
    expect(parsePiModels('Error loading extension foo\nprovider model context\n')).toEqual([])
  })

  it('parses context window token suffixes', () => {
    expect(parseContextWindowTokens('200K')).toBe(200_000)
    expect(parseContextWindowTokens('128k')).toBe(128_000)
    expect(parseContextWindowTokens('1M')).toBe(1_000_000)
    expect(parseContextWindowTokens('1.5M')).toBe(1_500_000)
    expect(parseContextWindowTokens('64000')).toBe(64_000)
    expect(parseContextWindowTokens('0K')).toBeUndefined()
    expect(parseContextWindowTokens('abc')).toBeUndefined()
    expect(parseContextWindowTokens('fooK')).toBeUndefined()
  })
})

describe('probeHarnessModels', () => {
  const fixedTime = '2026-12-31T12:00:00.000Z'

  it.effect('reports no_list_command for codex and claude without spawning a probe', () =>
    Effect.gen(function* () {
      const called: string[] = []

      const spawner = yield* spawnerLayer((cmd, args, real) => {
        called.push(`${cmd} ${args.join(' ')}`)

        return real.spawn(ChildProcess.make('true', []))
      })

      const reports = yield* probeHarnessModels(['codex', 'claude'], { listedAt: fixedTime }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
      )

      expect(called).toEqual([])
      expect(reports).toEqual([
        { harness: 'codex', listedAt: fixedTime, models: 'unknown', why: 'no_list_command' },
        { harness: 'claude', listedAt: fixedTime, models: 'unknown', why: 'no_list_command' }
      ])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('probes antigravity and pi and parses their stdout', () =>
    Effect.gen(function* () {
      const spawner = yield* spawnerLayer((cmd, args, real) => {
        if (cmd === 'agy' && args[0] === 'models')
          return real.spawn(ChildProcess.make('printf', ['Fetching models...\ngemini-4-neon-medium\tGemini 4 Neon\n']))

        if (cmd === 'pi' && args[0] === '--list-models')
          return real.spawn(ChildProcess.make('printf', ['provider model context\nanthropic claude-sonnet-4-5 200K\n']))

        return real.spawn(ChildProcess.make('false', []))
      })

      const reports = yield* probeHarnessModels(['antigravity', 'pi'], { listedAt: fixedTime }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
      )

      expect(reports).toEqual([
        {
          harness: 'antigravity',
          listedAt: fixedTime,
          models: [{ id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon' }]
        },
        {
          harness: 'pi',
          listedAt: fixedTime,
          models: [{ id: 'anthropic/claude-sonnet-4-5', contextWindow: 200_000 }]
        }
      ])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('reports failed, unparsable, and timed_out without throwing', () =>
    Effect.gen(function* () {
      const spawner = yield* spawnerLayer((cmd, _args, real) => {
        if (cmd === 'missing-agy') return real.spawn(ChildProcess.make('__kitman_nonexistent_binary__', []))

        if (cmd === 'failing-pi') return real.spawn(ChildProcess.make('sh', ['-c', 'exit 1']))

        if (cmd === 'garbage-agy') return real.spawn(ChildProcess.make('printf', ['Fetching...\nno tabs\n']))

        if (cmd === 'slow-pi') return real.spawn(ChildProcess.make('sh', ['-c', 'sleep 5']))

        return real.spawn(ChildProcess.make('false', []))
      })

      const missing = yield* probeHarnessModels(['antigravity'], {
        binaries: { antigravity: 'missing-agy' },
        listedAt: fixedTime
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))

      const failing = yield* probeHarnessModels(['pi'], {
        binaries: { pi: 'failing-pi' },
        listedAt: fixedTime
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))

      const unparsable = yield* probeHarnessModels(['antigravity'], {
        binaries: { antigravity: 'garbage-agy' },
        listedAt: fixedTime
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))

      const timedOut = yield* probeHarnessModels(['pi'], {
        binaries: { pi: 'slow-pi' },
        timeout: '100 millis',
        listedAt: fixedTime
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))

      expect(missing).toEqual([{ harness: 'antigravity', listedAt: fixedTime, models: 'unknown', why: 'failed' }])
      expect(failing).toEqual([{ harness: 'pi', listedAt: fixedTime, models: 'unknown', why: 'failed' }])
      expect(unparsable).toEqual([
        { harness: 'antigravity', listedAt: fixedTime, models: 'unknown', why: 'unparsable' }
      ])
      expect(timedOut).toEqual([{ harness: 'pi', listedAt: fixedTime, models: 'unknown', why: 'timed_out' }])
    }).pipe(Effect.provide(BunServices.layer))
  )
})

describe('createHarnessModelsCache', () => {
  it.effect(
    'caches probes within TTL, refreshes in background when stale or harnesses change, and avoids overlap',
    () =>
      Effect.gen(function* () {
        let harnesses: string[] = ['antigravity', 'pi']
        const calls: string[][] = []
        const updates: number[] = []
        let gate = yield* Deferred.make<void>()

        yield* Deferred.succeed(gate, undefined)

        const cache = createHarnessModelsCache({
          harnesses: () => harnesses,
          ttl: '10 minutes',
          probe: list => {
            calls.push([...list])
            const currentGate = gate

            return Deferred.await(currentGate).pipe(
              Effect.as(
                list.map(harness => ({
                  harness,
                  listedAt: '2026-12-31T12:00:00.000Z',
                  models: 'unknown' as const,
                  why: 'no_list_command' as const
                }))
              )
            )
          },
          onUpdate: reports => updates.push(reports.length)
        })

        // Startup probe waits once and populates cache.
        yield* cache.refreshNow
        expect(calls).toEqual([['antigravity', 'pi']])
        expect(updates).toEqual([2])

        // Repeated heartbeat refreshes within TTL do not re-probe.
        yield* cache.refreshIfStale
        yield* TestClock.adjust('5 minutes')
        yield* cache.refreshIfStale
        expect(calls).toHaveLength(1)

        // Advancing past TTL triggers a non-blocking background refresh; a second call while in flight is ignored.
        gate = yield* Deferred.make<void>()
        yield* TestClock.adjust('5 minutes')
        yield* cache.refreshIfStale
        yield* cache.refreshIfStale
        expect(calls).toHaveLength(2)
        yield* Deferred.succeed(gate, undefined)
        yield* Effect.yieldNow
        yield* Effect.yieldNow
        expect(updates).toEqual([2, 2])

        // Changing the harness list triggers a refresh even within TTL.
        harnesses = ['antigravity', 'codex', 'pi']
        yield* cache.refreshIfStale
        yield* Effect.yieldNow
        yield* Effect.yieldNow
        expect(calls).toHaveLength(3)
        expect(calls[2]).toEqual(['antigravity', 'codex', 'pi'])
        expect(updates).toEqual([2, 2, 3])
      })
  )
})
