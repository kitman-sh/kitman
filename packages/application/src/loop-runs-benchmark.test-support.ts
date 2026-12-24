import type { RunStatus } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import type { JsonValue } from '@kitman/core/runtime-type'
import { toDate } from '@kitman/core/time'
import {
  kitBundles,
  kitVersions,
  organizations,
  repoBindings,
  runJournalActivities,
  runJournalDeferreds,
  runs,
  runVerifications,
  stepAttempts,
  workUnits
} from '@kitman/db'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { sql } from 'drizzle-orm'
import { DefaultServices, EffectLogger, make as makeDrizzle } from 'drizzle-orm/effect-postgres'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import buildJournal from '../fixtures/build-journal.json'
import { KitmanDb } from './db'

export const loopRunsBenchmark = {
  workspaceId: 'loop-runs-benchmark',
  teamId: 'loop-runs-benchmark-team',
  loop: 'build',
  loopRuns: 500,
  otherRuns: 10_000
} as const

const { workspaceId, teamId, loop, loopRuns, otherRuns } = loopRunsBenchmark

const seedNumber = 1135

const day = 86_400_000

/** No seeded Run is newer; fixed, so every run seeds the same data. */
const seededAt = Date.UTC(2026, 11, 1)

const spreadDays = 60

/** The Loop page's three Runs reads: its newest 10, its last week, and its last succeeded ones with their graphs. */
export const loopPageReads = {
  recent: { workspaceId, loop, limit: 10, graph: false },
  week: { workspaceId, loop, createdAfter: toDate(seededAt - 7 * day).toISOString(), limit: 100, graph: false },
  typical: { workspaceId, loop, states: ['succeeded'], limit: 10 }
} as const

const otherLoops = ['review', 'plan', 'conductor', 'tidy', 'research', 'pm-mission'] as const

const taskCount = 100

const kitVersionId = 'loop-runs-benchmark-kit-version'

const repoBindingId = 'loop-runs-benchmark-repo'

const kitBundleDigest = digestSha256('loop-runs-benchmark', 'hex')

/** Mulberry32: numbers in [0, 1) that depend on the seed alone. */
const randomFrom = (seed: number) => {
  let state = seed

  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed

    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
}

const statusAt = (draw: number): RunStatus => (draw < 0.8 ? 'completed' : draw < 0.95 ? 'failed' : 'canceled')

const taskIdOf = (index: number) => `loop-runs-benchmark-task-${index % taskCount}`

const runRow = (input: {
  readonly id: string
  readonly index: number
  readonly loopId: string
  readonly status: RunStatus
  readonly createdAt: Date
  readonly parent?: { readonly runId: string; readonly deferredName: string }
}) => {
  const completedAt = toDate(input.createdAt.getTime() + 45 * 60_000)

  return {
    id: input.id,
    workspaceId,
    teamId,
    taskId: taskIdOf(input.index),
    parentRunId: input.parent?.runId ?? null,
    parentDeferredName: input.parent?.deferredName ?? null,
    loopId: input.loopId,
    resourceVersion: 1,
    claimable: false,
    status: input.status,
    triggerJson: {
      event: 'manual.requested',
      eventId: `${input.id}-event`,
      occurredAt: input.createdAt.toISOString(),
      metadata: { requestedByUserId: 'ada' }
    },
    stateJson: { stepStates: [], resultMetadata: {} },
    inputJson: { taskId: taskIdOf(input.index), outcome: 'feature' },
    outputJson: input.status === 'completed' ? { settled: true, unsettled: [] } : null,
    failureSummary: input.status === 'failed' ? 'Step "implemented/implement" failed: its checks failed' : null,
    kitVersionId,
    kitBundleDigest,
    startedAt: input.createdAt,
    completedAt,
    createdAt: input.createdAt,
    updatedAt: completedAt
  }
}

type SeededRun = ReturnType<typeof runRow>

/** The Build Loop's journal entries as its program recorded them, a second apart from the Run's start. */
const journalRows = (run: SeededRun) => {
  const at = (index: number) => toDate(run.createdAt.getTime() + index * 1000)
  const deferredAt = Object.keys(buildJournal.activities).length

  const activities = Object.entries<JsonValue>(buildJournal.activities).map(([key, exitJson], index) => {
    const slash = key.lastIndexOf('/')

    return {
      runId: run.id,
      name: key.slice(0, slash),
      attempt: Number(key.slice(slash + 1)),
      exitJson,
      createdAt: at(index)
    }
  })

  const deferreds = Object.entries<JsonValue>(buildJournal.deferreds).map(([name, exitJson], index) => ({
    runId: run.id,
    name,
    exitJson,
    createdAt: at(deferredAt + index)
  }))

  return { activities, deferreds }
}

const launched = (run: SeededRun, prefixes: readonly string[]) =>
  Object.keys(buildJournal.deferreds).flatMap((deferredName, index) => {
    const slash = deferredName.indexOf('/')

    return prefixes.includes(deferredName.slice(0, slash))
      ? [
          {
            deferredName,
            step: deferredName.slice(slash + 1),
            index,
            createdAt: toDate(run.createdAt.getTime() + index * 1000)
          }
        ]
      : []
  })

const attemptRows = (run: SeededRun) =>
  launched(run, ['agent_work']).map(({ deferredName, step, index, createdAt }) => ({
    id: `${run.id}-${step}`,
    workspaceId,
    teamId,
    taskId: run.taskId,
    runId: run.id,
    stepKey: step,
    sequence: index,
    required: false,
    outputRejections: 0,
    reviewEvidenceJson: [],
    attempt: 1,
    deferredName,
    checkout: 'write' as const,
    status: 'completed' as const,
    inputManifestJson: { manifestVersion: 1 as const, assembledAt: createdAt.toISOString(), entries: [] },
    executionJson: { agent: { id: 'implementer' }, metadata: {} },
    submittedOutputJson: { summary: 'Keyed the cache by locale', claims: ['Tests pass'] },
    tokensReported: true,
    inputTokens: 120_000,
    outputTokens: 9_000,
    cachedTokens: 2_400_000,
    startedAt: createdAt,
    completedAt: createdAt,
    createdAt,
    updatedAt: createdAt
  }))

const verificationRows = (run: SeededRun) =>
  launched(run, ['verify']).map(({ deferredName, step, createdAt }) => ({
    id: `${run.id}-${step}`,
    workspaceId,
    teamId,
    runId: run.id,
    repoBindingId,
    step,
    deferredName,
    revision: 'b'.repeat(40),
    checksJson: [],
    status: 'completed' as const,
    resultJson: { passed: true },
    createdAt
  }))

const reviewRows = (run: SeededRun, index: number) =>
  launched(run, ['call']).map(({ deferredName, step, createdAt }) =>
    runRow({
      id: `${run.id}-${step}`,
      index,
      loopId: 'review',
      status: 'completed',
      createdAt,
      parent: { runId: run.id, deferredName }
    })
  )

const orchestrationRow = (run: SeededRun) => ({
  id: `${run.id}-orchestration`,
  workspaceId,
  teamId,
  runId: run.id,
  kind: 'orchestration' as const,
  status: 'completed' as const,
  leaseAttempt: 1,
  settledAt: run.completedAt,
  rootRunCreatedAt: run.createdAt,
  createdAt: run.createdAt,
  updatedAt: run.completedAt
})

const topLevelRuns = () => {
  const random = randomFrom(seedNumber)
  const createdAt = () => toDate(seededAt - Math.floor(random() * spreadDays * day))

  const ofLoop = Array.from({ length: loopRuns }, (_, index) =>
    runRow({ id: `build-${index}`, index, loopId: loop, status: statusAt(random()), createdAt: createdAt() })
  )

  const others = Array.from({ length: otherRuns }, (_, index) =>
    runRow({
      id: `other-${index}`,
      index,
      loopId: otherLoops[Math.floor(random() * otherLoops.length)] ?? 'review',
      status: statusAt(random()),
      createdAt: createdAt()
    })
  )

  return { ofLoop, others }
}

const inChunks = <Row, E, R>(rows: readonly Row[], insert: (chunk: Row[]) => Effect.Effect<unknown, E, R>) =>
  Effect.forEach(
    Array.from({ length: Math.ceil(rows.length / 500) }, (_, index) => rows.slice(index * 500, (index + 1) * 500)),
    insert,
    { discard: true }
  )

/** Fills an empty, migrated database with the benchmark's Runs, the same rows on every call. */
export const seedLoopRunsBenchmark = Effect.gen(function* () {
  const db = yield* KitmanDb
  const createdAt = toDate(seededAt - spreadDays * day)
  const { ofLoop, others } = topLevelRuns()
  const journals = ofLoop.map(journalRows)

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt })
  yield* seedTeam(db, { workspaceId, teamId, key: 'LRB' })

  for (let index = 0; index < taskCount; index++)
    yield* seedTask(db, { id: taskIdOf(index), workspaceId, teamId, key: 'LRB', number: index + 1, createdAt })
  yield* db.insert(repoBindings).values({
    id: repoBindingId,
    workspaceId,
    teamId,
    provider: 'gitlab',
    host: 'gitlab.com',
    owner: 'acme',
    name: 'app',
    defaultTargetBranch: 'main'
  })
  yield* db.insert(kitBundles).values({ digest: kitBundleDigest, bundle: Buffer.from('') })
  yield* db.insert(kitVersions).values({
    id: kitVersionId,
    workspaceId,
    number: 1,
    bundleDigest: kitBundleDigest,
    declarationsJson: { loops: [loop, ...otherLoops].map(id => ({ id, title: id })) },
    protocolVersion: 1,
    clean: true,
    deployedByActorType: 'human',
    deployedByActorId: 'ada',
    deployedForUserId: 'ada',
    deployedAt: createdAt,
    status: 'dev'
  })

  const topLevel = [...ofLoop, ...others].toSorted((a, b) => a.createdAt.getTime() - b.createdAt.getTime())

  yield* inChunks(topLevel, chunk => db.insert(runs).values(chunk))
  yield* inChunks(ofLoop.flatMap(reviewRows), chunk => db.insert(runs).values(chunk))
  yield* inChunks(topLevel.map(orchestrationRow), chunk => db.insert(workUnits).values(chunk))
  yield* inChunks(ofLoop.flatMap(attemptRows), chunk => db.insert(stepAttempts).values(chunk))
  yield* inChunks(ofLoop.flatMap(verificationRows), chunk => db.insert(runVerifications).values(chunk))
  yield* inChunks(
    journals.flatMap(({ activities }) => activities),
    chunk => db.insert(runJournalActivities).values(chunk)
  )
  yield* inChunks(
    journals.flatMap(({ deferreds }) => deferreds),
    chunk => db.insert(runJournalDeferreds).values(chunk)
  )
  yield* db.execute(sql`vacuum analyze`)
})

export type Statement = { readonly query: string; readonly params: readonly unknown[] }

/** The database, handing `record` every statement it sends. */
export const recordingKitmanDb = (record: (statement: Statement) => void) =>
  Layer.effect(KitmanDb)(
    makeDrizzle().pipe(
      Effect.provide(
        Layer.merge(
          DefaultServices,
          EffectLogger.layerFromDrizzle({ logQuery: (query, params) => record({ query, params }) })
        )
      )
    )
  )
