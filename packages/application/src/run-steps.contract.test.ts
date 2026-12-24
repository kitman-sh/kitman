import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { journalFailure, journalSuccess, phaseEnded, phaseEntered, type RunStatus } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import type { JsonValue } from '@kitman/core/runtime-type'
import { toDate } from '@kitman/core/time'
import {
  kitBundles,
  kitVersions,
  organizations,
  runJournalActivities,
  runJournalDeferreds,
  runs,
  stepAttempts
} from '@kitman/db'
import { scratchDatabase } from '@kitman/db/migration-test-support'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TasksLive } from '@kitman/tasks/infrastructure'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import buildJournal from '../fixtures/build-journal.json'
import { KitmanDb, KitmanDbLive } from './db'
import { ProgramRunStoreLive } from './program-run.store'
import { RunOperations, RunOperationsLive } from './run-operations'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const workspaceId = 'run-steps-workspace'

const kitVersionId = 'run-steps-kit-version'

const kitBundleDigest = digestSha256('run-steps', 'hex')

const createdAt = Date.UTC(2026, 10, 1, 10)

const at = (second: number) => toDate(createdAt + second * 1000)

type Entry = { readonly name: string; readonly exit: JsonValue; readonly resolved?: JsonValue }

/** The journal `testLoop` wrote of a Build before it declared phases, over two Review rounds. */
const beforePhases = Object.entries<JsonValue>(buildJournal.activities).map(([key, exit]): Entry => {
  const name = key.slice(0, key.lastIndexOf('/'))

  const resolved = Object.entries<JsonValue>(buildJournal.deferreds).find(([deferred]) => deferred === name)?.[1]

  return { name, exit, ...(resolved === undefined ? undefined : { resolved }) }
})

const failedInImplement: readonly Entry[] = [
  { name: phaseEntered('Prepare'), exit: journalSuccess({ title: 'Prepare' }) },
  { name: 'write_back/write-back:started', exit: journalSuccess(null) },
  { name: phaseEnded('Prepare'), exit: journalSuccess({ ok: true }) },
  { name: phaseEntered('Implement'), exit: journalSuccess({ title: 'Implement' }) },
  {
    name: 'agent_work/implemented/implement',
    exit: journalSuccess(null),
    resolved: journalFailure({ step: 'implemented/implement', reason: 'The agent gave up' })
  },
  { name: phaseEnded('Implement'), exit: journalSuccess({ ok: false }) }
]

const seedBuild = (id: string, status: RunStatus, entries: readonly Entry[]) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb

    yield* db.insert(runs).values({
      id,
      workspaceId,
      loopId: 'build',
      resourceVersion: 1,
      claimable: false,
      status,
      triggerJson: {
        event: 'manual.requested',
        eventId: `${id}-event`,
        occurredAt: at(0).toISOString(),
        metadata: { requestedByUserId: 'ada' }
      },
      stateJson: { stepStates: [], resultMetadata: {} },
      inputJson: { words: 'Cache sessions per locale' },
      kitVersionId,
      kitBundleDigest,
      createdAt: at(0),
      updatedAt: at(0)
    })

    for (const [second, { name, exit, resolved }] of entries.entries()) {
      yield* db
        .insert(runJournalActivities)
        .values({ runId: id, name, attempt: 1, exitJson: exit, createdAt: at(second) })

      if (resolved !== undefined)
        yield* db.insert(runJournalDeferreds).values({ runId: id, name, exitJson: resolved, createdAt: at(second) })

      if (name.startsWith('agent_work/'))
        yield* db.insert(stepAttempts).values({
          id: `${id}-${name}`,
          workspaceId,
          runId: id,
          stepKey: name.slice('agent_work/'.length),
          sequence: second,
          attempt: 1,
          required: true,
          outputRejections: 0,
          reviewEvidenceJson: [],
          tokensReported: false,
          deferredName: name,
          status: status === 'failed' ? 'failed' : 'completed',
          launchJson: {
            role: 'implementer',
            agentId: 'implementer',
            harness: 'claude',
            prompt: 'Build it.',
            outputSchema: { type: 'object' }
          },
          inputManifestJson: { manifestVersion: 1, assembledAt: at(second).toISOString(), entries: [] },
          executionJson: { agent: { id: 'implementer' }, metadata: {} },
          createdAt: at(second),
          updatedAt: at(second)
        })
    }
  })

contract('the Steps of a Run (PostgreSQL)', () => {
  const runtime = ManagedRuntime.make(
    RunOperationsLive.pipe(
      Layer.provideMerge(ProgramRunStoreLive),
      Layer.provideMerge(Layer.merge(KitmanDbLive, TasksLive)),
      Layer.provide(scratchDatabase('run-steps'))
    )
  )

  const operations = <A, E>(ask: (service: RunOperations['Service']) => Effect.Effect<A, E>) =>
    Effect.promise(() => runtime.runPromise(Effect.flatMap(RunOperations, ask)))

  const stepsOf = (runId: string) =>
    Effect.map(
      operations(service => service.show(runId)),
      shown => shown.graph
    )

  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* KitmanDb

        yield* db
          .insert(organizations)
          .values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: at(0) })
        yield* db.insert(kitBundles).values({ digest: kitBundleDigest, bundle: Buffer.from('') })
        yield* db.insert(kitVersions).values({
          id: kitVersionId,
          workspaceId,
          number: 1,
          bundleDigest: kitBundleDigest,
          declarationsJson: { loops: [{ id: 'build', title: 'Build' }] },
          protocolVersion: 1,
          clean: true,
          deployedByActorType: 'human',
          deployedByActorId: 'ada',
          deployedForUserId: 'ada',
          deployedAt: at(0),
          status: 'dev'
        })
        yield* seedBuild('before-phases', 'completed', beforePhases)
        yield* seedBuild('failed-phase', 'failed', failedInImplement)
      })
    )
  )

  afterAll(() => runtime.dispose())

  it.live('are the journaled Steps by declared name for a Build journaled before phases existed', () =>
    Effect.gen(function* () {
      const { steps, stepsSource } = yield* stepsOf('before-phases')

      expect(stepsSource).toBe('journal')
      expect(steps?.map(({ title, state }) => [title, state])).toEqual([
        ['Update the Task', 'done'],
        ['Task criteria', 'done'],
        ['reproduced', 'done'],
        ['implemented', 'done'],
        ['rallied', 'done'],
        ['opened', 'done']
      ])
    })
  )

  it.live('put a failed phase back to running when the Run resumes', () =>
    Effect.gen(function* () {
      const shown = Effect.map(stepsOf('failed-phase'), ({ steps }) =>
        steps?.map(({ title, state, attempts }) => [title, state, attempts])
      )

      expect(yield* shown).toEqual([
        ['Prepare', 'done', 1],
        ['Implement', 'failed', 1]
      ])

      yield* operations(service => service.resume('failed-phase'))

      expect(yield* shown).toEqual([
        ['Prepare', 'done', 1],
        ['Implement', 'running', 2]
      ])
    })
  )
})
