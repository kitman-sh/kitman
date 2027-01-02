import { beforeAll, expect, it } from '@effect/vitest'
import {
  createId,
  estimateClassificationTokens,
  redactSecretValues,
  type Classifier,
  type RunDiffPatchListing
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  changeRequests,
  kitVersions,
  repoBindings,
  runDiffStats,
  runnerReplicas,
  runners,
  runs,
  tasks
} from '@kitman/db'
import { seedTask } from '@kitman/db/test-tasks'
import { eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { createAgentRule, deleteAgentRule } from './agent-rule'
import { classificationInput, type DiffPatchReaders } from './classification-input'
import { createClassifier, deleteClassifier } from './classifier'
import { ApplicationError } from './errors'
import { createModelProfile, deleteModelProfile } from './model-profile'
import { ProgramRunStore } from './program-run.store'
import { contract, createProgramRunHarness, withDb } from './program-run.store.test-support'

const { id, workspaceId, teamId, run } = createProgramRunHarness('classification-input')

const userId = `${id}-user`

const repoId = `${id}-repo`

const hostId = `${id}-host`

const now = toDate(wallClockMillis())

const fakeForges = (
  handler: (input: {
    readonly base: string
    readonly head: string
  }) => Effect.Effect<RunDiffPatchListing | undefined, Error>
): DiffPatchReaders => ({
  changeRequests: () => Effect.succeed({ diffPatches: handler })
})

const seedRunner = (options: {
  readonly runnerId: string
  readonly harness: string
  readonly modelId: string
  readonly contextWindow?: number | undefined
  readonly stale?: boolean | undefined
}) =>
  run(
    withDb(db =>
      Effect.gen(function* () {
        const agentIdentityId = `${options.runnerId}-agent`
        const heartbeat = options.stale === true ? toDate(now.getTime() - 10 * 60_000) : now

        yield* db
          .insert(agents)
          .values({
            id: agentIdentityId,
            name: options.runnerId,
            hostId,
            mode: 'autonomous',
            publicKey: '{}',
            metadata: encodeJsonStringSync({ workspaceId, runnerId: options.runnerId }),
            createdAt: now,
            updatedAt: now
          })
          .onConflictDoNothing()

        yield* db
          .insert(runners)
          .values({
            id: options.runnerId,
            workspaceId,
            agentIdentityId,
            scopeKind: 'workspace',
            teamAccessMode: 'all',
            name: options.runnerId,
            status: 'active',
            capabilitiesJson: {
              harnesses: [options.harness],
              configWriters: [],
              sandboxBackends: ['srt'],
              deliveryTools: [],
              bun: { available: true },
              secretProviderTypes: [],
              resourceLimits: {},
              harnessModels: [
                {
                  harness: options.harness,
                  listedAt: heartbeat.toISOString(),
                  models: [
                    {
                      id: options.modelId,
                      ...(options.contextWindow === undefined ? undefined : { contextWindow: options.contextWindow })
                    }
                  ]
                }
              ]
            },
            lastHeartbeatAt: heartbeat,
            createdAt: now,
            updatedAt: now
          })
          .onConflictDoNothing()

        yield* db
          .insert(runnerReplicas)
          .values({
            id: `${options.runnerId}-replica`,
            workspaceId,
            runnerId: options.runnerId,
            name: options.runnerId,
            status: 'active',
            healthStatus: 'healthy',
            drainState: 'accepting',
            capacityJson: {},
            lastHeartbeatAt: heartbeat,
            createdAt: now,
            updatedAt: now
          })
          .onConflictDoNothing()
      })
    )
  )

const declareClassifierAgent = (runId: string, entry: JsonObject) =>
  run(
    withDb(db =>
      Effect.gen(function* () {
        const [row] = yield* db.select({ kitVersionId: runs.kitVersionId }).from(runs).where(eq(runs.id, runId))

        if (row?.kitVersionId == null) throw new Error('expected run to pin a kitVersionId')

        yield* db
          .update(kitVersions)
          .set({
            declarationsJson: sql`jsonb_set(${kitVersions.declarationsJson}, '{agents}', coalesce(${kitVersions.declarationsJson} -> 'agents', '{}'::jsonb) || ${encodeJsonStringSync({ classifier: entry })}::jsonb)`
          })
          .where(eq(kitVersions.id, row.kitVersionId))
      })
    )
  )

let taskNumber = 100

const makeRunWithTask = (options: {
  readonly title: string
  readonly description?: string
  readonly plannedPaths?: readonly string[]
  readonly promise?: string
  readonly headRevision?: string | null
  readonly repoBindingId?: string | null
  readonly baseBranch?: string | null
}) =>
  Effect.gen(function* () {
    const taskId = `task-${createId()}`

    taskNumber += 1

    const admitted = yield* run(
      Effect.flatMap(ProgramRunStore, store =>
        store.admit({
          workspaceId,
          teamId,
          loop: `${id}-hello`,
          input: {},
          actor: { actorType: 'human', actorId: userId },
          requestedByUserId: userId
        })
      )
    )

    const updated = yield* run(
      withDb(db =>
        Effect.gen(function* () {
          yield* seedTask(db, {
            id: taskId,
            workspaceId,
            teamId,
            key: 'CI',
            number: taskNumber,
            title: options.title,
            ...(options.description === undefined ? undefined : { description: options.description }),
            ...(options.plannedPaths === undefined ? undefined : { plannedPaths: [...options.plannedPaths] })
          })

          if (options.promise !== undefined) {
            yield* db.update(tasks).set({ promise: options.promise }).where(eq(tasks.id, taskId))
          }

          const [row] = yield* db
            .update(runs)
            .set({
              taskId,
              repoBindingId: options.repoBindingId === undefined ? repoId : options.repoBindingId,
              branch: `kitman/${admitted.id}`,
              baseBranch: options.baseBranch === undefined ? 'main' : options.baseBranch,
              headRevision: options.headRevision === undefined ? null : options.headRevision
            })
            .where(eq(runs.id, admitted.id))
            .returning()

          if (row === undefined) throw new Error('expected updated run')

          return row
        })
      )
    )

    return updated
  })

const modelClassifier = (
  inputs: readonly (
    | 'task.title'
    | 'task.description'
    | 'plan.ticket'
    | 'work.paths'
    | 'work.diff.stat'
    | 'work.diff.excerpt'
  )[]
): Pick<Classifier, 'name' | 'stages'> => ({
  name: 'area',
  stages: [{ kind: 'human' }, { kind: 'model', mode: 'shadow', inputs: [...inputs] }]
})

contract('classificationInput', () => {
  beforeAll(() =>
    Effect.runPromise(
      run(
        withDb(db =>
          Effect.gen(function* () {
            yield* db.insert(agentHosts).values({ id: hostId, createdAt: now, updatedAt: now }).onConflictDoNothing()

            yield* db
              .insert(repoBindings)
              .values({
                id: repoId,
                workspaceId,
                teamId,
                provider: 'github',
                host: 'github.com',
                owner: 'acme',
                name: 'app',
                defaultTargetBranch: 'main'
              })
              .onConflictDoNothing()
          })
        )
      )
    )
  )

  it.effect('AC1: orders declared sources and paths deterministically and returns the same SHA-256 hash', () =>
    Effect.gen(function* () {
      const headSha = '1'.repeat(40)

      const runRow = yield* makeRunWithTask({
        title: 'Classify API change',
        description: 'Updates route validation.',
        promise: 'Invalid payloads are refused.',
        plannedPaths: ['packages/z.ts', 'apps/api/routes.ts'],
        headRevision: headSha
      })

      yield* run(
        withDb(db =>
          db.insert(runDiffStats).values({
            runId: runRow.id,
            baseSha: '0'.repeat(40),
            headSha,
            filesJson: [
              { path: 'packages/z.ts', added: 4, removed: 1 },
              { path: 'apps/api/alpha.ts', added: 2, removed: 0 }
            ],
            complete: true,
            at: now
          })
        )
      )

      const reversedInputs = modelClassifier([
        'work.diff.stat',
        'work.paths',
        'plan.ticket',
        'task.description',
        'task.title'
      ])

      const canonicalInputs = modelClassifier([
        'task.title',
        'task.description',
        'plan.ticket',
        'work.paths',
        'work.diff.stat'
      ])

      const first = yield* run(withDb(db => classificationInput(db, runRow, reversedInputs, { now })))
      const second = yield* run(withDb(db => classificationInput(db, runRow, canonicalInputs, { now })))

      expect(first.promptText).toBe(second.promptText)
      expect(first.inputHash).toBe(second.inputHash)
      expect(first.inputHash).toBe(digestSha256(first.promptText, 'hex'))
      expect(first.headSha).toBe(headSha)
      expect(first.excerpt).toBe('none')
      expect(first.promptText).toBe(
        [
          '## Task Title\nClassify API change',
          '## Task Description\nUpdates route validation.',
          '## Plan Ticket\nPromise: Invalid payloads are refused.',
          '## Work Paths\n- apps/api/alpha.ts\n- apps/api/routes.ts\n- packages/z.ts',
          '## Diff Stat\n- apps/api/alpha.ts (+2 / -0)\n- packages/z.ts (+4 / -1)'
        ].join('\n\n')
      )
    })
  )

  it.effect('AC2: redacts planted secrets in Task description and diff excerpt before hashing', () =>
    Effect.gen(function* () {
      const headSha = '2'.repeat(40)
      const ghToken = 'ghp_abcdefghijklmnopqrstuvwxyz123456'
      const customSecret = 'kitman-run-secret-alpha-777'

      const runRow = yield* makeRunWithTask({
        title: 'Rotate webhook credentials',
        description: `Found leaked token ${ghToken} and custom=${customSecret}`,
        headRevision: headSha
      })

      yield* declareClassifierAgent(runRow.id, {
        role: 'judge',
        harness: 'claude',
        model: 'haiku',
        effort: 'low',
        toolless: true
      })

      yield* seedRunner({
        runnerId: `${id}-r-redact`,
        harness: 'claude',
        modelId: 'haiku',
        contextWindow: 10_000
      })

      const classifier = modelClassifier(['task.title', 'task.description', 'work.diff.excerpt'])

      const result = yield* run(
        withDb(db =>
          classificationInput(db, runRow, classifier, {
            now,
            redact: redactSecretValues([['WEBHOOK_SECRET', customSecret]]),
            forges: fakeForges(() =>
              Effect.succeed({
                baseSha: '0'.repeat(40),
                files: [
                  {
                    path: 'src/webhook.ts',
                    patch: `@@ -1,1 +1,2 @@\n+const a = "${ghToken}"\n+const b = "${customSecret}"`
                  }
                ]
              })
            )
          })
        )
      )

      expect(result.excerpt).toBe('included')
      expect(result.promptText).not.toContain(ghToken)
      expect(result.promptText).not.toContain(customSecret)
      expect(result.promptText).toContain('[REDACTED:credential]')
      expect(result.promptText).toContain('[Secret WEBHOOK_SECRET]')
      expect(result.inputHash).toBe(digestSha256(result.promptText, 'hex'))
    })
  )

  it.effect(
    'AC3: uses smallest known window across candidates (Profile over Runner, ignores tag rules), keeps whole hunks, and returns left_out when no window is known',
    () =>
      Effect.gen(function* () {
        const headSha = '3'.repeat(40)
        const profileName = `${id}-prof-small`
        const classifierName = `${id}-tag-clf`

        const runRow = yield* makeRunWithTask({
          title: 'Window budget check',
          headRevision: headSha
        })

        // When no Runner reports a contextWindow for the Kit's `classifier` candidate, excerpt is left_out and forge is not called.
        yield* declareClassifierAgent(runRow.id, {
          role: 'judge',
          harness: 'claude',
          model: 'no-window-model',
          effort: 'low',
          toolless: true
        })

        let forgeCalls = 0
        const classifier = modelClassifier(['task.title', 'work.diff.excerpt'])

        const leftOut = yield* run(
          withDb(db =>
            classificationInput(db, runRow, classifier, {
              now,
              forges: fakeForges(() => {
                forgeCalls += 1

                return Effect.succeed({ baseSha: '0'.repeat(40), files: [] })
              })
            })
          )
        )

        expect(leftOut.excerpt).toBe('left_out')
        expect(leftOut.budget.contextWindow).toBeUndefined()
        expect(forgeCalls).toBe(0)

        // Now seed two counted Runners (different windows) + one stale Runner (smaller, must be ignored).
        yield* declareClassifierAgent(runRow.id, {
          role: 'judge',
          harness: 'claude',
          model: 'haiku',
          effort: 'low',
          toolless: true
        })
        yield* seedRunner({ runnerId: `${id}-r-big`, harness: 'claude', modelId: 'haiku', contextWindow: 80_000 })
        yield* seedRunner({ runnerId: `${id}-r-small`, harness: 'claude', modelId: 'haiku', contextWindow: 1_000 })
        yield* seedRunner({
          runnerId: `${id}-r-stale`,
          harness: 'claude',
          modelId: 'haiku',
          contextWindow: 10,
          stale: true
        })

        const hunk1 = '@@ -1 +1 @@\n-one\n+two'
        const hunk2 = `@@ -10 +10 @@\n-${'x'.repeat(5_000)}\n+y`

        const runnerBounded = yield* run(
          withDb(db =>
            classificationInput(db, runRow, classifier, {
              now,
              forges: fakeForges(() =>
                Effect.succeed({
                  baseSha: '0'.repeat(40),
                  files: [{ path: 'src/a.ts', patch: `${hunk1}\n${hunk2}` }]
                })
              )
            })
          )
        )

        expect(runnerBounded.excerpt).toBe('included')
        expect(runnerBounded.budget.contextWindow).toBe(1_000)
        expect(runnerBounded.promptText).toContain(hunk1)
        expect(runnerBounded.promptText).not.toContain('x'.repeat(50))
        expect(estimateClassificationTokens(runnerBounded.promptText)).toBeLessThanOrEqual(1_000)

        // Add an unconditional rule backed by a Profile with explicit contextWindow=250 (overrides Runner's 1_000)
        // AND a conditional tag rule that MUST be ignored when resolving the `classifier` Agent.
        const smallProfile = (yield* run(
          withDb(db =>
            createModelProfile(
              db,
              { workspaceId },
              { name: profileName, harness: 'claude', model: 'haiku', contextWindow: 250, userId }
            )
          )
        )).profile

        const tagClf = yield* run(
          withDb(db =>
            createClassifier(
              db,
              { workspaceId },
              {
                name: classifierName,
                description: 'Test tag classifier',
                cardinality: 'one',
                tags: [{ name: 'fast', description: 'fast tag' }],
                stages: [{ kind: 'human' }],
                userId
              }
            )
          )
        )

        const uncondRule = yield* run(
          withDb(db =>
            createAgentRule(
              db,
              { workspaceId },
              {
                match: { agent: 'classifier' },
                set: { candidates: [smallProfile.name] },
                userId
              }
            )
          )
        )

        const tagRule = yield* run(
          withDb(db =>
            createAgentRule(
              db,
              { workspaceId },
              {
                match: { agent: 'classifier', facts: { fact: `tag.${tagClf.name}`, is: 'fast' } },
                set: { candidates: [{ harness: 'claude', model: 'nonexistent-tag-model' }] },
                userId
              }
            )
          )
        )

        yield* Effect.gen(function* () {
          const profileBounded = yield* run(
            withDb(db =>
              classificationInput(db, runRow, classifier, {
                now,
                forges: fakeForges(() =>
                  Effect.succeed({
                    baseSha: '0'.repeat(40),
                    files: [{ path: 'src/a.ts', patch: hunk1 }]
                  })
                )
              })
            )
          )

          expect(profileBounded.budget.contextWindow).toBe(250)
          expect(profileBounded.excerpt).toBe('included')
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              yield* run(withDb(db => deleteAgentRule(db, { workspaceId }, tagRule.id, { userId }))).pipe(Effect.ignore)
              yield* run(withDb(db => deleteAgentRule(db, { workspaceId }, uncondRule.id, { userId }))).pipe(
                Effect.ignore
              )
              yield* run(withDb(db => deleteClassifier(db, { workspaceId }, tagClf.name, { userId }))).pipe(
                Effect.ignore
              )
              yield* run(withDb(db => deleteModelProfile(db, { workspaceId }, smallProfile.name, { userId }))).pipe(
                Effect.ignore
              )
            })
          )
        )
      })
  )

  it.effect('AC4: reads the new head and produces a different hash when headRevision moves and the stat changes', () =>
    Effect.gen(function* () {
      const head1 = 'a'.repeat(40)
      const head2 = 'b'.repeat(40)

      const runRow = yield* makeRunWithTask({
        title: 'Head moved test',
        headRevision: head1
      })

      yield* declareClassifierAgent(runRow.id, {
        role: 'judge',
        harness: 'claude',
        model: 'haiku',
        effort: 'low',
        toolless: true
      })

      yield* seedRunner({
        runnerId: `${id}-r-head`,
        harness: 'claude',
        modelId: 'haiku',
        contextWindow: 10_000
      })

      yield* run(
        withDb(db =>
          db.insert(runDiffStats).values([
            {
              runId: runRow.id,
              baseSha: '0'.repeat(40),
              headSha: head1,
              filesJson: [{ path: 'apps/web/a.vue', added: 3, removed: 1 }],
              complete: true,
              at: now
            },
            {
              runId: runRow.id,
              baseSha: '0'.repeat(40),
              headSha: head2,
              filesJson: [{ path: 'apps/api/b.ts', added: 12, removed: 4 }],
              complete: true,
              at: now
            }
          ])
        )
      )

      const seenHeads: string[] = []
      const classifier = modelClassifier(['task.title', 'work.diff.stat', 'work.diff.excerpt'])

      const forges = fakeForges(({ head }) => {
        seenHeads.push(head)

        return Effect.succeed({
          baseSha: '0'.repeat(40),
          files: [
            {
              path: head === head1 ? 'apps/web/a.vue' : 'apps/api/b.ts',
              patch: head === head1 ? '@@ -1 +1 @@\n-old\n+web' : '@@ -1 +1 @@\n-old\n+api'
            }
          ]
        })
      })

      const snap1 = yield* run(withDb(db => classificationInput(db, runRow, classifier, { now, forges })))
      const movedRun = { ...runRow, headRevision: head2 }
      const snap2 = yield* run(withDb(db => classificationInput(db, movedRun, classifier, { now, forges })))

      expect(seenHeads).toEqual([head1, head2])
      expect(snap1.headSha).toBe(head1)
      expect(snap2.headSha).toBe(head2)
      expect(snap1.promptText).toContain('apps/web/a.vue (+3 / -1)')
      expect(snap2.promptText).toContain('apps/api/b.ts (+12 / -4)')
      expect(snap1.inputHash).not.toBe(snap2.inputHash)
    })
  )

  it.effect('gracefully skips forge fetch for non-SHA heads, forked ChangeRequests, and forge failures', () =>
    Effect.gen(function* () {
      const headSha = '4'.repeat(40)
      const nonShaRun = yield* makeRunWithTask({ title: 'Non-SHA', headRevision: 'origin/main' })
      const classifier = modelClassifier(['task.title', 'work.diff.excerpt'])

      let called = false

      const nonShaSnap = yield* run(
        withDb(db =>
          classificationInput(db, nonShaRun, classifier, {
            now,
            forges: fakeForges(() => {
              called = true

              return Effect.succeed({ baseSha: '0'.repeat(40), files: [] })
            })
          })
        )
      )

      expect(called).toBe(false)
      expect(nonShaSnap.headSha).toBeUndefined()
      expect(nonShaSnap.excerpt).toBe('left_out')

      const forkedRun = yield* makeRunWithTask({ title: 'Forked PR', headRevision: headSha })

      yield* run(
        withDb(db =>
          db.insert(changeRequests).values({
            id: `${id}-cr-fork`,
            workspaceId,
            teamId,
            repoBindingId: repoId,
            provider: 'github',
            host: 'github.com',
            owner: 'acme',
            repositoryName: 'app',
            providerRepositoryId: 'acme/app',
            externalId: `42-${id}-cr-fork`,
            url: 'https://github.com/acme/app/pull/42',
            title: 'Forked',
            sourceBranch: forkedRun.branch ?? '',
            targetBranch: 'main',
            status: 'open',
            draft: false,
            providerMetadataJson: { forked: true },
            lastObservedAt: now,
            createdByActorType: 'human',
            createdByActorId: userId,
            createdAt: now,
            updatedAt: now
          })
        )
      )

      let forkedCalls = 0

      const forkedSnap = yield* run(
        withDb(db =>
          classificationInput(db, forkedRun, classifier, {
            now,
            forges: fakeForges(() => {
              forkedCalls += 1

              return Effect.succeed({ baseSha: '0'.repeat(40), files: [] })
            })
          })
        )
      )

      expect(forkedCalls).toBe(0)
      expect(forkedSnap.headSha).toBe(headSha)
      expect(forkedSnap.excerpt).toBe('left_out')

      const failingRun = yield* makeRunWithTask({ title: 'Forge failure', headRevision: headSha })

      const failingForgeSnap = yield* run(
        withDb(db =>
          classificationInput(db, failingRun, classifier, {
            now,
            forges: fakeForges(() => Effect.fail(new ApplicationError('forge_unavailable', 'forge unavailable')))
          })
        )
      )

      expect(failingForgeSnap.headSha).toBe(headSha)
      expect(failingForgeSnap.excerpt).toBe('left_out')
    })
  )

  it.effect('AC5: falls back to the shipped price catalogue contextWindow when Profile and Runner omit it', () =>
    Effect.gen(function* () {
      const headSha = '5'.repeat(40)

      const runRow = yield* makeRunWithTask({
        title: 'Catalogue context window fallback',
        headRevision: headSha
      })

      yield* declareClassifierAgent(runRow.id, {
        role: 'judge',
        harness: 'antigravity',
        model: 'gemini-4-neon-high',
        toolless: true
      })

      const classifier = modelClassifier(['task.title', 'work.diff.excerpt'])

      const snap = yield* run(
        withDb(db =>
          classificationInput(db, runRow, classifier, {
            now,
            forges: fakeForges(() => Effect.succeed({ baseSha: '0'.repeat(40), files: [] }))
          })
        )
      )

      expect(snap.budget.contextWindow).toBe(1_000_000)
    })
  )
})
