import { beforeAll, expect, it } from '@effect/vitest'
import { ChoiceRecord, createId, type Classifier, type RunDiffPatchListing, type SimilarResult } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  classifierModelCache,
  kitVersions,
  labels,
  members,
  organizations,
  runClassifications,
  runnerReplicas,
  runners,
  runs,
  stepAttempts,
  taskLabels,
  tasks,
  teamMembers,
  teams,
  users,
  workUnits
} from '@kitman/db'
import { TeamReader } from '@kitman/db/team-reader'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { Notifications } from '@kitman/tasks/application'
import { and, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { createAgentRule, deleteAgentRule } from './agent-rule'
import { classificationInput, type DiffPatchReaders } from './classification-input'
import { createClassifier, updateClassifier } from './classifier'
import { ApplicationNotFoundError } from './errors'
import { createModelProfile, deleteModelProfile } from './model-profile'
import { admitIn, ProgramRunStore } from './program-run.store'
import { contract, createProgramRunHarness, withDb } from './program-run.store.test-support'
import { triggerRunClassificationsForRun } from './run-classifications'
import type { SimilarServiceValue } from './similar'
import { taskSimilarIn } from './similar-task'
import { correctTaskClassifierTags } from './task-classifier-corrections'
import { readTaskClassifierTags } from './task-classifier-tags'

const { id, workspaceId, teamId, run } = createProgramRunHarness('classification-examples')

const userId = `${id}-user`

const outsiderUserId = `${id}-outsider`

const privateTeamId = `${id}-private-team`

const now = toDate(wallClockMillis())

const fakeForges = (patch: string): DiffPatchReaders => ({
  changeRequests: () =>
    Effect.succeed({
      diffPatches: (): Effect.Effect<RunDiffPatchListing | undefined, Error> =>
        Effect.succeed({
          baseSha: 'a'.repeat(40),
          files: [{ path: 'src/auth.ts', patch }]
        })
    })
})

const makeSimilarStub = (
  handler: (input: Parameters<SimilarServiceValue['find']>[0]) => Effect.Effect<SimilarResult, Error>
): SimilarServiceValue => ({
  find: input => handler(input),
  recordClick: () => Effect.die('recordClick unused in classification-examples test')
})

let nextTaskNumber = 200

const declareClassifierAgent = (runId: string) =>
  run(
    withDb(db =>
      Effect.gen(function* () {
        const [row] = yield* db.select({ kitVersionId: runs.kitVersionId }).from(runs).where(eq(runs.id, runId))

        if (row?.kitVersionId == null) throw new Error('expected run to pin a kitVersionId')

        const entry: JsonObject = {
          role: 'judge',
          harness: 'claude',
          model: 'haiku',
          effort: 'low',
          toolless: true
        }

        yield* db
          .update(kitVersions)
          .set({
            declarationsJson: sql`jsonb_set(${kitVersions.declarationsJson}, '{agents}', coalesce(${kitVersions.declarationsJson} -> 'agents', '{}'::jsonb) || ${encodeJsonStringSync({ classifier: entry })}::jsonb)`
          })
          .where(eq(kitVersions.id, row.kitVersionId))
      })
    )
  )

const createTaskWithRun = (options: {
  readonly title: string
  readonly taskTeamId?: string
  readonly requestedByUserId?: string | null
  readonly headRevision?: string | null
}) =>
  Effect.gen(function* () {
    const taskId = `task-${createId()}`
    const targetTeam = options.taskTeamId ?? teamId

    nextTaskNumber += 1

    const admitted = yield* run(
      Effect.flatMap(ProgramRunStore, store =>
        store.admit({
          workspaceId,
          teamId: targetTeam,
          loop: `${id}-hello`,
          input: {},
          actor: { actorType: 'human', actorId: options.requestedByUserId ?? userId },
          requestedByUserId: options.requestedByUserId ?? userId
        })
      )
    )

    return yield* run(
      withDb(db =>
        Effect.gen(function* () {
          yield* seedTask(db, {
            id: taskId,
            workspaceId,
            teamId: targetTeam,
            key: 'EX',
            number: nextTaskNumber,
            title: options.title
          })

          const triggerJson =
            options.requestedByUserId === null
              ? {
                  event: 'manual',
                  eventId: createId(),
                  occurredAt: now.toISOString(),
                  metadata: {}
                }
              : {
                  event: 'manual',
                  eventId: createId(),
                  occurredAt: now.toISOString(),
                  metadata: { requestedByUserId: options.requestedByUserId ?? userId }
                }

          const [row] = yield* db
            .update(runs)
            .set({
              taskId,
              headRevision: options.headRevision === undefined ? null : options.headRevision,
              triggerJson
            })
            .where(eq(runs.id, admitted.id))
            .returning()

          if (row === undefined) throw new Error('expected updated run')

          return row
        })
      )
    )
  }).pipe(Effect.tap(row => declareClassifierAgent(row.id)))

const attachTaskLabel = (taskId: string, labelName: string) =>
  run(
    withDb(db =>
      Effect.gen(function* () {
        const [existing] = yield* db
          .select({ id: labels.id })
          .from(labels)
          .where(and(eq(labels.workspaceId, workspaceId), eq(labels.name, labelName)))
          .limit(1)

        const labelId =
          existing?.id ??
          (yield* db
            .insert(labels)
            .values({
              id: `lbl-${createId()}`,
              workspaceId,
              name: labelName,
              color: '#64748b'
            })
            .returning({ id: labels.id })
            .pipe(
              Effect.map(([row]) => {
                if (row === undefined) throw new Error('expected inserted label row')

                return row.id
              })
            ))

        yield* db.insert(taskLabels).values({ taskId, labelId }).onConflictDoNothing()
      })
    )
  )

const withClassifierProfile = (contextWindow: number) =>
  Effect.gen(function* () {
    const profile = (yield* run(
      withDb(db =>
        createModelProfile(
          db,
          { workspaceId },
          {
            name: `clf-win-${createId().slice(0, 6)}`,
            harness: 'claude',
            model: 'haiku',
            contextWindow,
            userId
          }
        )
      )
    )).profile

    const rule = yield* run(
      withDb(db =>
        createAgentRule(
          db,
          { workspaceId },
          {
            match: { agent: 'classifier' },
            set: { candidates: [profile.name] },
            userId
          }
        )
      )
    )

    return {
      profile,
      rule,
      cleanup: () =>
        run(
          withDb(db =>
            Effect.gen(function* () {
              yield* deleteAgentRule(db, { workspaceId }, rule.id, { userId })
              yield* deleteModelProfile(db, { workspaceId }, profile.name, { userId })
            })
          )
        )
    }
  })

const createAreaClassifier = (
  name: string,
  inputs: readonly ('task.title' | 'work.diff.excerpt')[] = ['task.title']
): Effect.Effect<Classifier, Error> =>
  run(
    withDb(db =>
      createClassifier(
        db,
        { workspaceId },
        {
          name,
          description: 'Area classifier',
          cardinality: 'one',
          tags: [
            { name: 'frontend', description: 'UI' },
            { name: 'backend', description: 'API' },
            { name: 'infra', description: 'Infra' }
          ],
          stages: [{ kind: 'human' }, { kind: 'model', mode: 'live', inputs: [...inputs] }],
          userId
        }
      )
    )
  )

contract('classificationInput examples (KIT-890)', () => {
  beforeAll(() =>
    Effect.runPromise(
      run(
        withDb(db =>
          Effect.gen(function* () {
            yield* db
              .insert(users)
              .values([
                { id: userId, name: 'Member', email: `${userId}@test.local` },
                { id: outsiderUserId, name: 'Outsider', email: `${outsiderUserId}@test.local` }
              ])
              .onConflictDoNothing()

            yield* db
              .insert(members)
              .values([
                { id: `${id}-mem-1`, organizationId: workspaceId, userId, role: 'owner', createdAt: now },
                {
                  id: `${id}-mem-2`,
                  organizationId: workspaceId,
                  userId: outsiderUserId,
                  role: 'member',
                  createdAt: now
                }
              ])
              .onConflictDoNothing()

            yield* seedTeam(db, {
              teamId: privateTeamId,
              workspaceId,
              key: 'PRV',
              name: 'Private Team'
            })

            yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))

            yield* db
              .insert(teamMembers)
              .values({
                id: `${id}-tm-priv`,
                teamId: privateTeamId,
                userId
              })
              .onConflictDoNothing()

            // Ensure workspace exists (created by harness)
            yield* db.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, workspaceId))
          })
        )
      )
    )
  )

  it.effect(
    'AC1: pages similar() across two cursor pages in rank order, skips untagged neighbours, prefers corrections over labels, and matches baseInputHash at Step start',
    () =>
      Effect.gen(function* () {
        const classifier = yield* createAreaClassifier(`area-ac1-${createId().slice(0, 6)}`, [
          'task.title',
          'work.diff.excerpt'
        ])

        const windowSetup = yield* withClassifierProfile(400)

        try {
          const headSha = 'b'.repeat(40)
          const targetRun = yield* createTaskWithRun({ title: 'Fix token refresh', headRevision: headSha })

          const n1 = `task-${createId()}`
          const n2 = `task-${createId()}`
          const n3 = `task-${createId()}`
          const n4 = `task-${createId()}`

          yield* run(
            withDb(db =>
              Effect.gen(function* () {
                yield* seedTask(db, { id: n1, workspaceId, teamId, key: 'EX', number: 501, title: 'Untagged one' })
                yield* seedTask(db, { id: n2, workspaceId, teamId, key: 'EX', number: 502, title: 'Auth API retry' })
                yield* seedTask(db, { id: n3, workspaceId, teamId, key: 'EX', number: 503, title: 'Untagged two' })
                yield* seedTask(db, { id: n4, workspaceId, teamId, key: 'EX', number: 504, title: 'Login form button' })
              })
            )
          )

          yield* attachTaskLabel(n2, `${classifier.name}:backend`)
          yield* attachTaskLabel(n4, `${classifier.name}:backend`)

          // Correction overrides label on n4 (KIT-830 correction-before-labels).
          yield* run(
            withDb(db =>
              correctTaskClassifierTags(db, {
                workspaceId,
                taskId: n4,
                teamId,
                classifierName: classifier.name,
                tags: ['frontend'],
                by: userId
              })
            )
          )

          const seenCursors: (string | undefined)[] = []

          const similar = makeSimilarStub(input =>
            Effect.gen(function* () {
              const reader = yield* Effect.serviceOption(TeamReader)

              expect(Option.getOrUndefined(reader)).toEqual({ person: userId })
              expect(input.scope).toEqual({ teamId })
              expect(input.to).toEqual({ kind: 'task', id: targetRun.taskId })
              expect(input.kinds).toEqual(['task'])

              seenCursors.push(input.cursor)

              if (input.cursor === undefined) {
                return {
                  items: [
                    {
                      kind: 'task',
                      id: n1,
                      title: 'Untagged one',
                      owner: { kind: 'team', teamId },
                      link: '/work/tasks/EX-501',
                      matchedBy: 'lexical',
                      rank: 1
                    },
                    {
                      kind: 'task',
                      id: n2,
                      title: 'Auth API retry',
                      owner: { kind: 'team', teamId },
                      link: '/work/tasks/EX-502',
                      matchedBy: 'lexical',
                      rank: 2
                    }
                  ],
                  mode: 'lexical_only',
                  lexicalReason: 'no_embedder',
                  pageInfo: { limit: 2, hasNextPage: true, nextCursor: 'cursor-page-2' }
                }
              }

              expect(input.cursor).toBe('cursor-page-2')

              return {
                items: [
                  {
                    kind: 'task',
                    id: n3,
                    title: 'Untagged two',
                    owner: { kind: 'team', teamId },
                    link: '/work/tasks/EX-503',
                    matchedBy: 'lexical',
                    rank: 3
                  },
                  {
                    kind: 'task',
                    id: n4,
                    title: 'Login form button',
                    owner: { kind: 'team', teamId },
                    link: '/work/tasks/EX-504',
                    matchedBy: 'lexical',
                    rank: 4
                  }
                ],
                mode: 'lexical_only',
                lexicalReason: 'no_embedder',
                pageInfo: { limit: 2, hasNextPage: false }
              }
            })
          )

          const snapWithForge = yield* run(
            withDb(db =>
              classificationInput(db, targetRun, classifier, {
                now,
                similar,
                examplePageSize: 2,
                forges: fakeForges('@@ -1 +1 @@\n-old\n+new')
              })
            )
          )

          expect(seenCursors).toEqual([undefined, 'cursor-page-2'])
          expect(snapWithForge.exampleIds).toEqual([n2, n4])
          expect(snapWithForge.examples).toEqual([
            { taskId: n2, title: 'Auth API retry', tags: ['backend'] },
            { taskId: n4, title: 'Login form button', tags: ['frontend'] }
          ])
          expect(snapWithForge.promptText).toContain(`- [${n2}] Auth API retry => backend`)
          expect(snapWithForge.promptText).toContain(`- [${n4}] Login form button => frontend`)
          expect(snapWithForge.promptText.indexOf(n2)).toBeLessThan(snapWithForge.promptText.indexOf(n4))
          expect(snapWithForge.promptText).not.toContain(n1)
          expect(snapWithForge.promptText).not.toContain(n3)
          expect(snapWithForge.promptText).not.toContain('Login form button => backend')

          // Step-start lookup without `forges` matches `baseInputHash` identically.
          const stepStartSnap = yield* run(
            withDb(db => classificationInput(db, targetRun, classifier, { now, similar, examplePageSize: 2 }))
          )

          expect(stepStartSnap.baseInputHash).toBe(snapWithForge.baseInputHash)
          expect(stepStartSnap.exampleIds).toEqual([n2, n4])

          // ChoiceRecord schema accepts `classifiers[].exampleIds` provenance.
          const decoded = yield* Schema.decodeEffect(ChoiceRecord)({
            version: 1,
            agent: { id: 'coder', kit: 'platform', kitVersion: '1', extendsChain: ['coder'] },
            candidates: [
              { harness: 'claude', source: { kind: 'kit_agent', kit: 'platform', agent: 'coder', fields: {} } }
            ],
            classifiers: [
              {
                classifierId: classifier.id,
                revision: classifier.revision,
                stage: 'model',
                tags: ['backend'],
                reasons: [],
                exampleIds: [...snapWithForge.exampleIds]
              }
            ]
          })

          expect(decoded.classifiers?.[0]?.exampleIds).toEqual([n2, n4])

          // readTaskClassifierTags returns the same tagged neighbours while NEVER setting a tag (kNN never sets a tag).
          expect(targetRun.taskId).not.toBeNull()
          const targetTaskId = targetRun.taskId ?? ''

          const [taskRow] = yield* run(withDb(db => db.select().from(tasks).where(eq(tasks.id, targetTaskId)).limit(1)))

          expect(taskRow).toBeDefined()

          if (taskRow === undefined) return

          const tagsView = yield* run(
            withDb(db =>
              readTaskClassifierTags(db, taskRow, {
                reader: { person: userId },
                canCorrect: true,
                similar,
                actor: { actorType: 'human', actorId: userId },
                examplePageSize: 2
              })
            )
          )

          const entry = tagsView.items.find(item => item.classifier.id === classifier.id)

          expect(entry).toBeDefined()
          expect(entry?.tags).toBe('unknown')
          expect(entry?.stage).toBeUndefined()
          expect(entry?.neighbours?.map(neighbour => ({ taskId: neighbour.taskId, tags: neighbour.tags }))).toEqual([
            { taskId: n2, tags: ['backend'] },
            { taskId: n4, tags: ['frontend'] }
          ])
        } finally {
          yield* windowSetup.cleanup()
        }
      })
  )

  it.effect('AC2: neighbours the Run actor cannot read are never included (ADR-0076 private Team isolation)', () =>
    Effect.gen(function* () {
      const classifier = yield* createAreaClassifier(`area-ac2-${createId().slice(0, 6)}`)
      const windowSetup = yield* withClassifierProfile(400)

      try {
        const privTask = `task-${createId()}`
        const openTask = `task-${createId()}`

        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* seedTask(db, {
                id: privTask,
                workspaceId,
                teamId: privateTeamId,
                key: 'PRV',
                number: 601,
                title: 'Secret private fix'
              })

              yield* seedTask(db, {
                id: openTask,
                workspaceId,
                teamId,
                key: 'EX',
                number: 602,
                title: 'Public open fix'
              })
            })
          )
        )

        yield* attachTaskLabel(privTask, `${classifier.name}:infra`)
        yield* attachTaskLabel(openTask, `${classifier.name}:backend`)

        // Run owned by outsider (not a member of privateTeamId).
        const outsiderRun = yield* createTaskWithRun({
          title: 'Outsider task',
          requestedByUserId: outsiderUserId
        })

        // Even if a buggy similar() returned privTask, readHumanTagsForTasks enforces readableTeam().
        const leakySimilar = makeSimilarStub(() =>
          Effect.succeed({
            items: [
              {
                kind: 'task',
                id: privTask,
                title: 'Secret private fix',
                owner: { kind: 'team', teamId: privateTeamId },
                link: '/work/tasks/PRV-601',
                matchedBy: 'lexical',
                rank: 1
              },
              {
                kind: 'task',
                id: openTask,
                title: 'Public open fix',
                owner: { kind: 'team', teamId },
                link: '/work/tasks/EX-602',
                matchedBy: 'lexical',
                rank: 2
              }
            ],
            mode: 'lexical_only',
            lexicalReason: 'no_embedder',
            pageInfo: { limit: 20, hasNextPage: false }
          })
        )

        const outsiderSnap = yield* run(
          withDb(db => classificationInput(db, outsiderRun, classifier, { now, similar: leakySimilar }))
        )

        expect(outsiderSnap.exampleIds).toEqual([openTask])
        expect(outsiderSnap.promptText).not.toContain(privTask)
        expect(outsiderSnap.promptText).not.toContain('Secret private fix')

        // When the target Run's Task is in a private Team and similar() throws not_found for an outsider, return [].
        const privTeamRun = yield* createTaskWithRun({
          title: 'Private target',
          taskTeamId: privateTeamId,
          requestedByUserId: outsiderUserId
        })

        const refusingSimilar = makeSimilarStub(() => Effect.fail(new ApplicationNotFoundError('Not found')))

        const deniedSnap = yield* run(
          withDb(db => classificationInput(db, privTeamRun, classifier, { now, similar: refusingSimilar }))
        )

        expect(deniedSnap.exampleIds).toEqual([])
        expect(deniedSnap.examples).toEqual([])

        // Private Team member DOES see privTask.
        const memberRun = yield* createTaskWithRun({
          title: 'Member target',
          taskTeamId: privateTeamId,
          requestedByUserId: userId
        })

        const memberSnap = yield* run(
          withDb(db => classificationInput(db, memberRun, classifier, { now, similar: leakySimilar }))
        )

        expect(memberSnap.exampleIds).toContain(privTask)

        // Fail-closed when Run has no actor (requestedByUserId absent and no explicit actor).
        const noActorRun = yield* createTaskWithRun({
          title: 'No actor target',
          requestedByUserId: null
        })

        let calledForNoActor = false

        const trackingSimilar = makeSimilarStub(() => {
          calledForNoActor = true

          return Effect.succeed({
            items: [],
            mode: 'lexical_only',
            lexicalReason: 'no_embedder',
            pageInfo: { limit: 20, hasNextPage: false }
          })
        })

        const noActorSnap = yield* run(
          withDb(db => classificationInput(db, noActorRun, classifier, { now, similar: trackingSimilar }))
        )

        expect(calledForNoActor).toBe(false)
        expect(noActorSnap.exampleIds).toEqual([])
      } finally {
        yield* windowSetup.cleanup()
      }
    })
  )

  it.effect(
    'AC3: correcting a neighbour tag without changing neighbour IDs changes inputHash and baseInputHash and misses cache',
    () =>
      Effect.gen(function* () {
        const classifier = yield* createAreaClassifier(`area-ac3-${createId().slice(0, 6)}`, [
          'task.title',
          'work.diff.excerpt'
        ])

        const windowSetup = yield* withClassifierProfile(400)

        try {
          const headSha = 'c'.repeat(40)
          const targetRun = yield* createTaskWithRun({ title: 'Cache invalidation test', headRevision: headSha })
          const neighbourId = `task-${createId()}`

          yield* run(
            withDb(db =>
              seedTask(db, {
                id: neighbourId,
                workspaceId,
                teamId,
                key: 'EX',
                number: 701,
                title: 'Neighbour task'
              })
            )
          )

          yield* attachTaskLabel(neighbourId, `${classifier.name}:backend`)

          const similar = makeSimilarStub(() =>
            Effect.succeed({
              items: [
                {
                  kind: 'task',
                  id: neighbourId,
                  title: 'Neighbour task',
                  owner: { kind: 'team', teamId },
                  link: '/work/tasks/EX-701',
                  matchedBy: 'lexical',
                  rank: 1
                }
              ],
              mode: 'lexical_only',
              lexicalReason: 'no_embedder',
              pageInfo: { limit: 20, hasNextPage: false }
            })
          )

          const forges = fakeForges('@@ -1 +1 @@\n-a\n+b')

          const before = yield* run(
            withDb(db => classificationInput(db, targetRun, classifier, { now, similar, forges }))
          )

          expect(before.exampleIds).toEqual([neighbourId])
          expect(before.promptText).toContain(`- [${neighbourId}] Neighbour task => backend`)

          // Seed a cache entry matching `before.inputHash` and an Agent Rule referencing the Classifier.
          yield* run(
            withDb(db =>
              db.insert(classifierModelCache).values({
                id: createId(),
                workspaceId,
                classifierId: classifier.id,
                classifierRevision: classifier.revision,
                visibilityPartition: `workspace:${workspaceId}`,
                inputHash: before.inputHash,
                status: 'tags',
                tagsJson: ['backend'],
                reason: 'cached',
                model: 'haiku',
                createdAt: now
              })
            )
          )

          const tagRule = yield* run(
            withDb(db =>
              createAgentRule(
                db,
                { workspaceId },
                {
                  match: { facts: { fact: `tag.${classifier.name}`, is: 'backend' } },
                  set: { effort: 'low' },
                  userId
                }
              )
            )
          )

          try {
            // Correct neighbour tag from `backend` -> `frontend` (same neighbourId, same title!).
            yield* run(
              withDb(db =>
                correctTaskClassifierTags(db, {
                  workspaceId,
                  taskId: neighbourId,
                  teamId,
                  classifierName: classifier.name,
                  tags: ['frontend'],
                  by: userId
                })
              )
            )

            const after = yield* run(
              withDb(db => classificationInput(db, targetRun, classifier, { now, similar, forges }))
            )

            expect(after.exampleIds).toEqual(before.exampleIds)
            expect(after.inputHash).not.toBe(before.inputHash)
            expect(after.baseInputHash).not.toBe(before.baseInputHash)
            expect(after.promptText).toContain(`- [${neighbourId}] Neighbour task => frontend`)
            expect(after.promptText).not.toContain('Neighbour task => backend')

            // triggerRunClassificationsForRun must MISS the cache entry keyed by before.inputHash.
            const results = yield* run(
              withDb(db => triggerRunClassificationsForRun(db, targetRun.id, { now, similar, forges }))
            )

            const hit = results.find(item => item.classifierId === classifier.id)

            expect(hit).toBeDefined()
            expect(hit?.action).not.toBe('cache_hit')
            expect(hit?.inputHash).toBe(after.inputHash)

            const [stored] = yield* run(
              withDb(db =>
                db
                  .select()
                  .from(runClassifications)
                  .where(
                    and(eq(runClassifications.runId, targetRun.id), eq(runClassifications.classifierId, classifier.id))
                  )
                  .limit(1)
              )
            )

            expect(stored?.inputHash).toBe(after.inputHash)
            expect(stored?.baseInputHash).toBe(after.baseInputHash)
          } finally {
            yield* run(withDb(db => deleteAgentRule(db, { workspaceId }, tagRule.id, { userId })))
          }
        } finally {
          yield* windowSetup.cleanup()
        }
      })
  )

  it.effect('AC4: with no tagged neighbours, prompt text and hashes are identical to running without similar()', () =>
    Effect.gen(function* () {
      const classifier = yield* createAreaClassifier(`area-ac4-${createId().slice(0, 6)}`)
      const windowSetup = yield* withClassifierProfile(400)

      try {
        const targetRun = yield* createTaskWithRun({ title: 'No tagged neighbours yet' })
        const untaggedId = `task-${createId()}`

        yield* run(
          withDb(db =>
            seedTask(db, { id: untaggedId, workspaceId, teamId, key: 'EX', number: 801, title: 'No tag neighbour' })
          )
        )

        const similar = makeSimilarStub(() =>
          Effect.succeed({
            items: [
              {
                kind: 'task',
                id: untaggedId,
                title: 'No tag neighbour',
                owner: { kind: 'team', teamId },
                link: '/work/tasks/EX-801',
                matchedBy: 'lexical',
                rank: 1
              }
            ],
            mode: 'lexical_only',
            lexicalReason: 'no_embedder',
            pageInfo: { limit: 20, hasNextPage: false }
          })
        )

        const withoutSimilar = yield* run(withDb(db => classificationInput(db, targetRun, classifier, { now })))

        const withSimilar = yield* run(withDb(db => classificationInput(db, targetRun, classifier, { now, similar })))

        expect(withSimilar.examples).toEqual([])
        expect(withSimilar.exampleIds).toEqual([])
        expect(withSimilar.promptText).toBe(withoutSimilar.promptText)
        expect(withSimilar.inputHash).toBe(withoutSimilar.inputHash)
        expect(withSimilar.baseInputHash).toBe(withoutSimilar.baseInputHash)
        expect(withSimilar.promptText).not.toContain('## Examples')
      } finally {
        yield* windowSetup.cleanup()
      }
    })
  )

  it.effect('ignores outdated corrections for the current Classifier revision and respects context window budget', () =>
    Effect.gen(function* () {
      const classifier = yield* createAreaClassifier(`area-rev-${createId().slice(0, 6)}`)
      // Tiny window: fits target title + first short neighbour line, not second long neighbour line.
      const windowSetup = yield* withClassifierProfile(40)

      try {
        const targetRun = yield* createTaskWithRun({ title: 'Budget check' })
        const shortId = `task-${createId()}`
        const longId = `task-${createId()}`

        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* seedTask(db, { id: shortId, workspaceId, teamId, key: 'EX', number: 901, title: 'Short' })
              yield* seedTask(db, {
                id: longId,
                workspaceId,
                teamId,
                key: 'EX',
                number: 902,
                title: `Very long neighbour title ${'x'.repeat(200)}`
              })
            })
          )
        )

        // Attach valid label AND an `infra` correction, then update classifier to remove `infra`.
        yield* attachTaskLabel(shortId, `${classifier.name}:backend`)
        yield* run(
          withDb(db =>
            correctTaskClassifierTags(db, {
              workspaceId,
              taskId: shortId,
              teamId,
              classifierName: classifier.name,
              tags: ['infra'],
              by: userId
            })
          )
        )

        const updatedClassifier = yield* run(
          withDb(db =>
            updateClassifier(db, { workspaceId }, classifier.name, {
              tags: [
                { name: 'frontend', description: 'UI' },
                { name: 'backend', description: 'API' }
              ],
              userId
            })
          )
        )

        yield* attachTaskLabel(longId, `${classifier.name}:frontend`)

        const similar = makeSimilarStub(() =>
          Effect.succeed({
            items: [
              {
                kind: 'task',
                id: shortId,
                title: 'Short',
                owner: { kind: 'team', teamId },
                link: '/work/tasks/EX-901',
                matchedBy: 'lexical',
                rank: 1
              },
              {
                kind: 'task',
                id: longId,
                title: `Very long neighbour title ${'x'.repeat(200)}`,
                owner: { kind: 'team', teamId },
                link: '/work/tasks/EX-902',
                matchedBy: 'lexical',
                rank: 2
              }
            ],
            mode: 'lexical_only',
            lexicalReason: 'no_embedder',
            pageInfo: { limit: 20, hasNextPage: false }
          })
        )

        const snap = yield* run(withDb(db => classificationInput(db, targetRun, updatedClassifier, { now, similar })))

        // Outdated correction (`infra`) fell back to valid label (`backend`), and `longId` was stopped by budget.
        expect(snap.exampleIds).toEqual([shortId])
        expect(snap.examples).toEqual([{ taskId: shortId, title: 'Short', tags: ['backend'] }])
      } finally {
        yield* windowSetup.cleanup()
      }
    })
  )

  it.effect(
    'readTaskClassifierTags excludes private-team neighbours for outsiders and memoizes similar() pages across Classifiers',
    () =>
      Effect.gen(function* () {
        const classifierA = yield* createAreaClassifier(`area-tag-a-${createId().slice(0, 6)}`)
        const classifierB = yield* createAreaClassifier(`area-tag-b-${createId().slice(0, 6)}`)

        const targetTaskId = `task-${createId()}`
        const privNeighbourId = `task-${createId()}`
        const openNeighbourId = `task-${createId()}`

        yield* run(
          withDb(db =>
            Effect.gen(function* () {
              yield* seedTask(db, {
                id: targetTaskId,
                workspaceId,
                teamId,
                key: 'EX',
                number: 951,
                title: 'Login session refresh bug'
              })
              yield* seedTask(db, {
                id: privNeighbourId,
                workspaceId,
                teamId: privateTeamId,
                key: 'PRV',
                number: 952,
                title: 'Private login session token rotation'
              })
              yield* seedTask(db, {
                id: openNeighbourId,
                workspaceId,
                teamId,
                key: 'EX',
                number: 953,
                title: 'Public login session timeout fix'
              })
            })
          )
        )

        yield* attachTaskLabel(privNeighbourId, `${classifierA.name}:backend`)
        yield* attachTaskLabel(privNeighbourId, `${classifierB.name}:backend`)
        yield* attachTaskLabel(openNeighbourId, `${classifierA.name}:frontend`)
        yield* attachTaskLabel(openNeighbourId, `${classifierB.name}:frontend`)

        let findCalls = 0

        const leakyCountingSimilar = makeSimilarStub(() => {
          findCalls += 1

          return Effect.succeed({
            items: [
              {
                kind: 'task',
                id: privNeighbourId,
                title: 'Private login session token rotation',
                owner: { kind: 'team', teamId: privateTeamId },
                link: '/work/tasks/PRV-952',
                matchedBy: 'lexical',
                rank: 1
              },
              {
                kind: 'task',
                id: openNeighbourId,
                title: 'Public login session timeout fix',
                owner: { kind: 'team', teamId },
                link: '/work/tasks/EX-953',
                matchedBy: 'lexical',
                rank: 2
              }
            ],
            mode: 'lexical_only',
            lexicalReason: 'no_embedder',
            pageInfo: { limit: 20, hasNextPage: false }
          })
        })

        const [targetTask] = yield* run(
          withDb(db => db.select().from(tasks).where(eq(tasks.id, targetTaskId)).limit(1))
        )

        if (targetTask === undefined) return yield* Effect.die('expected seeded targetTask')

        const outsiderTags = yield* run(
          withDb(db =>
            readTaskClassifierTags(
              db,
              {
                id: targetTask.id,
                workspaceId: targetTask.workspaceId,
                teamId: targetTask.teamId,
                typeId: targetTask.typeId,
                priority: targetTask.priority,
                missionId: targetTask.missionId,
                plannedPathsJson: targetTask.plannedPathsJson,
                repoBindingId: targetTask.repoBindingId
              },
              {
                canCorrect: false,
                reader: { person: outsiderUserId },
                actor: { actorType: 'human', actorId: outsiderUserId },
                similar: leakyCountingSimilar
              }
            )
          )
        )

        const entryA = outsiderTags.items.find(item => item.classifier.id === classifierA.id)
        const entryB = outsiderTags.items.find(item => item.classifier.id === classifierB.id)

        const outsiderTagsJson = encodeJsonStringSync(outsiderTags)

        expect(entryA?.neighbours?.map(neighbour => neighbour.taskId)).toEqual([openNeighbourId])
        expect(entryB?.neighbours?.map(neighbour => neighbour.taskId)).toEqual([openNeighbourId])
        expect(outsiderTagsJson).not.toContain(privNeighbourId)
        expect(outsiderTagsJson).not.toContain('Private login session token rotation')
        // Both Classifiers shared the single memoized similar() page query.
        expect(findCalls).toBe(1)
      })
  )

  it.effect('similar.findIn reads strictly inside the caller transaction (sees uncommitted neighbour)', () =>
    Effect.gen(function* () {
      const uniqueToken = `uncommittedtx${createId().slice(0, 8)}`
      const templateId = `task-${createId()}`
      const targetId = `task-${createId()}`
      const neighbourId = `task-${createId()}`

      yield* run(
        withDb(db =>
          seedTask(db, {
            id: templateId,
            workspaceId,
            teamId,
            key: 'EX',
            number: 960,
            title: 'Template for tx test'
          })
        )
      )

      const [template] = yield* run(withDb(db => db.select().from(tasks).where(eq(tasks.id, templateId)).limit(1)))

      if (template === undefined) return yield* Effect.die('expected template task')

      const { search: _search, ...templateCols } = template

      class TestRollback {
        readonly _tag = 'TestRollback' as const
        constructor(readonly ids: readonly string[]) {}
      }

      const found = yield* run(
        withDb(db =>
          db
            .transaction(tx =>
              Effect.gen(function* () {
                // Insert both Tasks uncommitted inside `tx`; an outer-pool query could NOT see them.
                yield* tx.insert(tasks).values([
                  {
                    ...templateCols,
                    id: targetId,
                    taskKey: 'EX-961',
                    number: 961,
                    sortKey: '0000000961',
                    title: `Target ${uniqueToken}`
                  },
                  {
                    ...templateCols,
                    id: neighbourId,
                    taskKey: 'EX-962',
                    number: 962,
                    sortKey: '0000000962',
                    title: `Neighbour ${uniqueToken}`
                  }
                ])

                const similar = taskSimilarIn(tx)

                if (similar.findIn === undefined) return yield* Effect.die('expected findIn on task similar helper')

                const result = yield* similar
                  .findIn(tx, {
                    workspaceId,
                    actor: { actorType: 'human', actorId: userId },
                    scope: { teamId },
                    to: { kind: 'task', id: targetId },
                    kinds: ['task'],
                    limit: 5
                  })
                  .pipe(Effect.provideService(TeamReader, { person: userId }))

                // Roll back so the test leaves no uncommitted rows behind.
                return yield* Effect.fail(new TestRollback(result.items.map(item => item.id)))
              })
            )
            .pipe(
              Effect.catchIf(
                (error): error is TestRollback => error instanceof TestRollback,
                error => Effect.succeed(error.ids)
              )
            )
        )
      )

      expect(found).toContain(neighbourId)
    })
  )

  it.effect(
    'admitIn without explicit similar matches startAgentStep inputHash/baseInputHash with tagged neighbours present',
    () =>
      Effect.gen(function* () {
        const uniqueToken = `hashparity${createId().slice(0, 8)}`
        const classifier = yield* createAreaClassifier(`area-parity-${createId().slice(0, 6)}`)

        const rule = yield* run(
          withDb(db =>
            createAgentRule(
              db,
              { workspaceId, teamId },
              {
                match: { loop: `${id}-hello`, facts: { fact: `tag.${classifier.name}`, is: 'backend' } },
                set: { effort: 'low' },
                userId
              }
            )
          )
        )

        const windowSetup = yield* withClassifierProfile(100_000)

        try {
          const targetTaskId = `task-${createId()}`
          const neighbourTaskId = `task-${createId()}`

          yield* run(
            withDb(db =>
              Effect.gen(function* () {
                yield* seedTask(db, {
                  id: targetTaskId,
                  workspaceId,
                  teamId,
                  key: 'EX',
                  number: 971,
                  title: `Build ${uniqueToken} handler`
                })
                yield* seedTask(db, {
                  id: neighbourTaskId,
                  workspaceId,
                  teamId,
                  key: 'EX',
                  number: 972,
                  title: `Earlier ${uniqueToken} fix`
                })
              })
            )
          )

          yield* attachTaskLabel(neighbourTaskId, `${classifier.name}:backend`)

          // Admit via admitIn WITHOUT passing `options.similar` (same as run-launcher, program-events, mission-delivery).
          const admitted = yield* run(
            Effect.flatMap(Notifications, notifications =>
              withDb(db =>
                db
                  .transaction(tx =>
                    admitIn(tx, {
                      workspaceId,
                      teamId,
                      loop: `${id}-hello`,
                      input: {},
                      taskId: targetTaskId,
                      actor: { actorType: 'human', actorId: userId },
                      requestedByUserId: userId
                    })
                  )
                  .pipe(Effect.provideService(Notifications, notifications))
              )
            )
          )

          yield* declareClassifierAgent(admitted.id)
          yield* run(
            withDb(db =>
              Effect.gen(function* () {
                const [row] = yield* db
                  .select({ kitVersionId: runs.kitVersionId })
                  .from(runs)
                  .where(eq(runs.id, admitted.id))

                if (row?.kitVersionId == null) return yield* Effect.die('expected run to pin a kitVersionId')

                const plannerEntry: JsonObject = {
                  role: 'planner',
                  harness: 'claude',
                  model: 'haiku',
                  effort: 'low'
                }

                yield* db
                  .update(kitVersions)
                  .set({
                    declarationsJson: sql`jsonb_set(${kitVersions.declarationsJson}, '{agents}', coalesce(${kitVersions.declarationsJson} -> 'agents', '{}'::jsonb) || ${encodeJsonStringSync({ planner: plannerEntry })}::jsonb)`
                  })
                  .where(eq(kitVersions.id, row.kitVersionId))
              })
            )
          )

          const [persisted] = yield* run(
            withDb(db =>
              db
                .select()
                .from(runClassifications)
                .where(
                  and(eq(runClassifications.runId, admitted.id), eq(runClassifications.classifierId, classifier.id))
                )
                .limit(1)
            )
          )

          if (persisted === undefined) return yield* Effect.die('expected run_classifications row at admission')

          // Mark the stored classification row complete so startAgentStep attaches it to ChoiceRecord.
          yield* run(
            withDb(db =>
              db
                .update(runClassifications)
                .set({
                  status: 'tags',
                  tagsJson: ['backend'],
                  reason: 'Matches earlier neighbour'
                })
                .where(eq(runClassifications.id, persisted.id))
            )
          )

          // Verify startAgentStep reads the exact same inputHash/baseInputHash using similarService.
          const [orchUnit] = yield* run(
            withDb(db =>
              db
                .select()
                .from(workUnits)
                .where(and(eq(workUnits.runId, admitted.id), sql`${workUnits.kind} = 'orchestration'`))
                .limit(1)
            )
          )

          if (orchUnit === undefined) return yield* Effect.die('expected orchestration work unit')

          const runnerId = `${id}-parity-runner`
          const replicaId = `${runnerId}-replica`
          const hostId = `${runnerId}-host`
          const agentIdentityId = `${runnerId}-agent`
          const leaseId = `lease-${createId()}`
          const fencingToken = `fence-${createId()}`
          const capacitySlot = `orch-${createId()}`

          yield* run(
            withDb(db =>
              Effect.gen(function* () {
                yield* db
                  .insert(agentHosts)
                  .values({ id: hostId, name: hostId, userId, status: 'active', createdAt: now, updatedAt: now })
                  .onConflictDoNothing()
                yield* db
                  .insert(agents)
                  .values({
                    id: agentIdentityId,
                    name: runnerId,
                    hostId,
                    mode: 'autonomous',
                    publicKey: '{}',
                    metadata: encodeJsonStringSync({ workspaceId, runnerId }),
                    createdAt: now,
                    updatedAt: now
                  })
                  .onConflictDoNothing()
                yield* db
                  .insert(runners)
                  .values({
                    id: runnerId,
                    workspaceId,
                    agentIdentityId,
                    scopeKind: 'workspace',
                    teamAccessMode: 'all',
                    scopeTeamId: null,
                    ownerUserId: null,
                    name: runnerId,
                    status: 'active',
                    capabilitiesJson: {
                      harnesses: ['claude'],
                      configWriters: [],
                      sandboxBackends: ['srt'],
                      deliveryTools: [],
                      bun: { available: true },
                      secretProviderTypes: [],
                      resourceLimits: {},
                      toollessMode: true,
                      toollessHarnesses: ['claude']
                    },
                    lastHeartbeatAt: now,
                    createdAt: now,
                    updatedAt: now
                  })
                  .onConflictDoNothing()
                yield* db
                  .insert(runnerReplicas)
                  .values({
                    id: replicaId,
                    runnerId,
                    workspaceId,
                    name: runnerId,
                    status: 'active',
                    healthStatus: 'healthy',
                    drainState: 'accepting',
                    capacityJson: {},
                    lastHeartbeatAt: now,
                    createdAt: now,
                    updatedAt: now
                  })
                  .onConflictDoNothing()
                yield* db
                  .update(workUnits)
                  .set({
                    status: 'active',
                    leaseOwnerId: runnerId,
                    leaseRunnerReplicaId: replicaId,
                    leaseId,
                    fencingToken,
                    capacitySlot,
                    leaseExpiresAt: toDate(now.getTime() + 60_000),
                    lastHeartbeatAt: now
                  })
                  .where(eq(workUnits.id, orchUnit.id))
              })
            )
          )

          const started = yield* run(
            Effect.flatMap(ProgramRunStore, store =>
              store.startAgentStep(
                {
                  workUnitId: orchUnit.id,
                  leaseOwnerId: runnerId,
                  runnerReplicaId: replicaId,
                  leaseId,
                  attempt: orchUnit.leaseAttempt,
                  fencingToken,
                  capacitySlot
                },
                {
                  step: `plan-${createId().slice(0, 6)}`,
                  deferredName: `step/plan-${createId().slice(0, 6)}`,
                  role: 'planner',
                  agentId: 'planner',
                  prompt: 'Evaluate.',
                  outputSchema: { type: 'object' }
                }
              )
            )
          )

          const [attempt] = yield* run(
            withDb(db => db.select().from(stepAttempts).where(eq(stepAttempts.id, started.stepAttemptId)).limit(1))
          )

          const choice = Schema.decodeUnknownOption(ChoiceRecord)(attempt?.choiceRecordJson)

          expect(Option.isSome(choice)).toBe(true)

          const clfEntry = Option.getOrThrow(choice).classifiers?.find(entry => entry.classifierId === classifier.id)

          expect(clfEntry?.stage).toBe('model')
          expect(clfEntry?.tags).toEqual(['backend'])
          expect(clfEntry?.exampleIds).toEqual([neighbourTaskId])
        } finally {
          yield* run(withDb(db => deleteAgentRule(db, { workspaceId, teamId }, rule.id, { userId })))
          yield* windowSetup.cleanup()
        }
      })
  )
})
