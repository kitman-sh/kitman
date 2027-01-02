import {
  MaxHarnessModels,
  type RunnerHarnessModelEntry,
  type RunnerHarnessModelReason,
  type RunnerHarnessModelReport
} from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import * as Clock from 'effect/Clock'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import type { ChildProcessSpawner } from 'effect/process'
import { CommandFailed, runCommand } from './command'

const ansiEscapePattern = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, 'g')

const maxFieldLength = 200

const defaultProbeTimeout: Duration.Input = '5 seconds'

const defaultProbeForceKillAfter: Duration.Input = '2 seconds'

/** Default interval between background Harness model refreshes. */
export const DefaultHarnessModelsRefreshInterval = Duration.minutes(10)

const unknownContextPattern = /^(?:-|—|n\/a|unknown|\?)$/i

const providerTokenPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

const modelTokenPattern = /^[A-Za-z0-9][A-Za-z0-9._:/+-]*$/

const separatorLinePattern = /^[-─=]+(?:\s+[-─=]+)*$/

const contextWindowPattern = /^(\d+(?:\.\d+)?)([kKmM])?$/

const stripAnsi = (text: string) => text.replace(ansiEscapePattern, '')

const clipField = (value: string) => value.slice(0, maxFieldLength)

/** Reads a Pi context-window token like `200K`, `1M`, `1.5M`, or `128000` as an integer token count. */
export function parseContextWindowTokens(raw: string): number | undefined {
  const match = contextWindowPattern.exec(raw.trim())

  if (match === null) return undefined
  const numText = match[1]
  const suffix = match[2]?.toLowerCase()

  if (numText === undefined) return undefined
  const num = Number(numText)

  if (!Number.isFinite(num) || num <= 0) return undefined
  let scale = 1

  if (suffix === 'm') scale = 1_000_000
  else if (suffix === 'k') scale = 1_000

  const tokens = Math.round(num * scale)

  return Number.isSafeInteger(tokens) && tokens >= 1 ? tokens : undefined
}

const dedupeAndCap = (entries: readonly RunnerHarnessModelEntry[]): RunnerHarnessModelEntry[] => {
  const seen = new Set<string>()
  const result: RunnerHarnessModelEntry[] = []

  for (const entry of entries) {
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    result.push(entry)

    if (result.length >= MaxHarnessModels) break
  }

  return result
}

/**
 * Parses `agy models` output: each model line is `<id>\t<label>`.
 * Skips blank lines, any `"Fetching"` line, and lines without a tab separator.
 */
export function parseAgyModels(output: string): RunnerHarnessModelEntry[] {
  const entries: RunnerHarnessModelEntry[] = []

  for (const rawLine of stripAnsi(output).split(/\r?\n/)) {
    const trimmed = rawLine.trim()

    if (trimmed === '' || /^fetching\b/i.test(trimmed)) continue
    const tab = rawLine.indexOf('\t')

    if (tab === -1) continue
    const id = rawLine.slice(0, tab).trim()
    const labelText = rawLine.slice(tab + 1).trim()

    if (id === '' || id.length > maxFieldLength) continue
    entries.push(labelText === '' ? { id } : { id, label: clipField(labelText) })
  }

  return dedupeAndCap(entries)
}

/**
 * Parses `pi --list-models` output: a whitespace-separated table of `provider`, `model`, and `context`.
 * Emits ids as `provider/model` and skips headers, separators, and non-table lines (e.g. extension load errors).
 */
export function parsePiModels(output: string): RunnerHarnessModelEntry[] {
  const entries: RunnerHarnessModelEntry[] = []

  for (const rawLine of stripAnsi(output).split(/\r?\n/)) {
    const trimmed = rawLine.trim()

    if (trimmed === '' || separatorLinePattern.test(trimmed)) continue
    const columns = trimmed.split(/\s+/)

    if (columns.length < 3) continue
    const [provider, model, contextCol] = columns

    if (provider === undefined || model === undefined || contextCol === undefined) continue

    if (provider.toLowerCase() === 'provider' && model.toLowerCase() === 'model') continue

    if (!providerTokenPattern.test(provider) || !modelTokenPattern.test(model)) continue
    const contextWindow = parseContextWindowTokens(contextCol)

    if (contextWindow === undefined && !unknownContextPattern.test(contextCol)) continue
    const id = `${provider}/${model}`

    if (id.length > maxFieldLength) continue

    entries.push(contextWindow === undefined ? { id } : { id, contextWindow })
  }

  return dedupeAndCap(entries)
}

type ProbeSpec = {
  readonly defaultBinary: string
  readonly args: readonly string[]
  readonly parse: (output: string) => RunnerHarnessModelEntry[]
}

const probeSpecs = new Map<string, ProbeSpec>([
  [
    'antigravity',
    {
      defaultBinary: 'agy',
      args: ['models'],
      parse: parseAgyModels
    }
  ],
  [
    'pi',
    {
      defaultBinary: 'pi',
      args: ['--list-models'],
      parse: parsePiModels
    }
  ]
])

const probeOneHarness = (
  harness: string,
  options: {
    readonly timeout: Duration.Input
    readonly binaries?: Readonly<Record<string, string>>
    readonly listedAt?: string
  }
): Effect.Effect<RunnerHarnessModelReport, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const listedAt = options.listedAt ?? (yield* currentDate).toISOString()
    const spec = probeSpecs.get(harness)

    if (spec === undefined)
      return {
        harness,
        listedAt,
        models: 'unknown' as const,
        why: 'no_list_command' as const
      }

    const binary = options.binaries?.[harness] ?? spec.defaultBinary

    const outcome = yield* runCommand(binary, spec.args, {
      timeout: options.timeout,
      forceKillAfter: defaultProbeForceKillAfter
    }).pipe(
      Effect.map(stdout => ({ ok: true as const, stdout })),
      Effect.catch(error => {
        const why: RunnerHarnessModelReason =
          error instanceof CommandFailed && error.reason === 'timed out' ? 'timed_out' : 'failed'

        return Effect.succeed({ ok: false as const, why })
      })
    )

    if (!outcome.ok)
      return {
        harness,
        listedAt,
        models: 'unknown' as const,
        why: outcome.why
      }

    const models = spec.parse(outcome.stdout)

    if (models.length === 0)
      return {
        harness,
        listedAt,
        models: 'unknown' as const,
        why: 'unparsable' as const
      }

    return { harness, listedAt, models }
  })

/**
 * Probes each supplied Harness for its model list with a per-probe timeout.
 * Never fails: missing binaries, nonzero exits, timeouts, and unparsable output report `'unknown'` with `why`.
 * Harnesses without a list command (e.g. Codex, Claude Code) report `why: 'no_list_command'` without running a probe.
 */
export const probeHarnessModels = (
  harnesses: readonly string[],
  options: {
    readonly timeout?: Duration.Input
    readonly binaries?: Readonly<Record<string, string>>
    readonly listedAt?: string
  } = {}
): Effect.Effect<RunnerHarnessModelReport[], never, ChildProcessSpawner.ChildProcessSpawner> => {
  const unique = [...new Set(harnesses)]

  if (unique.length === 0) return Effect.succeed([])
  const timeout = options.timeout ?? defaultProbeTimeout

  return Effect.forEach(
    unique,
    harness =>
      probeOneHarness(harness, {
        timeout,
        ...(options.binaries === undefined ? undefined : { binaries: options.binaries }),
        ...(options.listedAt === undefined ? undefined : { listedAt: options.listedAt })
      }),
    { concurrency: 'unbounded' }
  )
}

/**
 * Caches Harness model probes so startup waits once (bounded by the probe timeout) while periodic heartbeats return
 * immediately and trigger a background refresh only when the TTL expires or the Harness list changes.
 */
export const createHarnessModelsCache = <R>(options: {
  readonly harnesses: () => readonly string[]
  readonly probe: (harnesses: readonly string[]) => Effect.Effect<RunnerHarnessModelReport[], never, R>
  readonly onUpdate: (reports: readonly RunnerHarnessModelReport[]) => void
  readonly ttl?: Duration.Input
}) => {
  const ttlMillis = Duration.toMillis(Duration.fromInputUnsafe(options.ttl ?? DefaultHarnessModelsRefreshInterval))
  let lastProbedAt: number | undefined
  let lastHarnessesKey: string | undefined
  let inFlight = false

  const currentHarnesses = () => {
    const list = [...new Set(options.harnesses())].sort()

    return { list, key: list.join('\0') }
  }

  const runProbe = (list: readonly string[], key: string) =>
    Effect.suspend(() => {
      inFlight = true

      return options.probe(list).pipe(
        Effect.flatMap(reports =>
          Effect.map(Clock.currentTimeMillis, now => {
            lastProbedAt = now
            lastHarnessesKey = key
            options.onUpdate(reports)
          })
        ),
        Effect.ensuring(Effect.sync(() => (inFlight = false)))
      )
    })

  const refreshNow: Effect.Effect<void, never, R> = Effect.gen(function* () {
    if (inFlight) return
    const { list, key } = currentHarnesses()

    yield* runProbe(list, key)
  })

  const refreshIfStale: Effect.Effect<void, never, R> = Effect.gen(function* () {
    if (inFlight) return
    const { list, key } = currentHarnesses()
    const now = yield* Clock.currentTimeMillis

    if (lastProbedAt !== undefined && lastHarnessesKey === key && now - lastProbedAt < ttlMillis) return

    yield* runProbe(list, key).pipe(Effect.forkDetach({ startImmediately: true }))
  })

  return { refreshNow, refreshIfStale }
}
