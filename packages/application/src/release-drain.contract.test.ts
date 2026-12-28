import { PgClient } from '@effect/sql-pg'
import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId, type ReleaseTrigger } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { mergeTurnResource } from '@kitman/core/resource-claim'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  changeRequests,
  changeRequestTasks,
  events,
  missions,
  releaseCommits,
  releaseDrainMerges,
  releases,
  resourceClaims,
  runs,
  tasks
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { TeamCommands } from '@kitman/tasks/application'
import { UserId } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, asc, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { recordMergeIn } from './program-run.store'
import { releaseDrained } from './release-drained'
import { ReleaseTriggers, ReleaseTriggersLive } from './release-trigger'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `release-drain-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const admission = TaskEventAdmissionLive.pipe(
  Layer.provide(Layer.merge(database, NotificationsPgLive.pipe(Layer.provide(client))))
)

const runtime = ManagedRuntime.make(
  Layer.mergeAll(
    database,
    NotificationsPgLive,
    ReleaseTriggersLive.pipe(Layer.provide(database)),
    TasksLive.pipe(Layer.provide(admission))
  ).pipe(Layer.provideMerge(client))
)

const run = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(effect: Effect.Effect<A, E, R>) =>
  Effect.promise(() => runtime.runPromise(effect))

const minutes = 60_000

const revisionOf = (name: string) => digestSha256(`${id}:${name}`, 'hex').slice(0, 40)

/** A Workspace whose Team releases by `trigger`, with a Loop of the release role that starts on a drained release.due. */
const line = (name: string, trigger: ReleaseTrigger | null = 'drain', maxWaitMinutes?: number) =>
  Effect.gen(function* () {
    const workspaceId = `${id}-${name}`
    const repoBindingId = `${workspaceId}-repo`
    const ada = UserId.make(`${workspaceId}-ada`)

    const team = yield* run(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, ${name}, ${workspaceId}, now())`
        yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
          VALUES (${ada}, 'Ada', ${`${ada}@example.com`}, true, now(), now())`
        yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
          VALUES (${`${ada}-member`}, ${workspaceId}, ${ada}, 'member', now())`

        const created = yield* (yield* TeamCommands).createFirstTeam({
          workspaceId,
          name: 'Platform',
          member: ada,
          actor: { type: 'human', id: ada }
        })

        yield* sql`INSERT INTO repo_bindings (id, workspace_id, team_id, provider, host, owner, name, default_target_branch)
          VALUES (${repoBindingId}, ${workspaceId}, ${created.id}, 'gitlab', 'gitlab.com', 'acme', ${repoBindingId}, 'main')`
        yield* deployedLoop({
          workspaceId,
          digest: digestSha256(`${workspaceId}:release`, 'hex'),
          loopSlug: `${workspaceId}-release`,
          manifest: {
            id: `${workspaceId}-release`,
            role: 'release',
            capabilities: [],
            checkout: 'none',
            input: { type: 'object', properties: { repoBindingId: { type: 'string' } } },
            when: [
              { name: 'mission', event: 'release.due', filter: { closesMission: true }, input: {} },
              {
                name: 'drain',
                event: 'release.due',
                filter: { drain: true },
                input: { repoBindingId: 'repoBindingId' }
              }
            ]
          },
          bundle: 'r',
          deployedForUserId: ada
        })
        yield* (yield* ReleaseTriggers).setTeam(workspaceId, created.id, {
          trigger,
          ...(maxWaitMinutes === undefined ? undefined : { maxWaitMinutes })
        })

        return created
      })
    )

    /** An open ChangeRequest. */
    const opened = (branch: string, targetBranch = 'main') =>
      Effect.gen(function* () {
        const changeRequestId = `${workspaceId}-${branch}`
        const now = toDate(wallClockMillis())

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.insert(changeRequests).values({
              id: changeRequestId,
              workspaceId,
              teamId: team.id,
              repoBindingId,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: 'acme',
              repositoryName: 'platform',
              providerRepositoryId: 'acme/platform',
              url: `https://gitlab.com/acme/platform/-/merge_requests/${branch}`,
              externalId: branch,
              title: branch,
              sourceBranch: branch,
              targetBranch,
              status: 'open',
              lastObservedAt: now,
              createdByActorType: 'agent',
              createdByActorId: 'run:build',
              createdAt: now,
              updatedAt: now
            })
          )
        )

        return changeRequestId
      })

    const merged = (changeRequestId: string) =>
      run(
        Effect.flatMap(KitmanDb, db =>
          db.transaction(tx =>
            recordMergeIn(tx, {
              workspaceId,
              changeRequestId,
              observationId: `${changeRequestId}:merged`,
              revision: revisionOf(changeRequestId)
            })
          )
        )
      )

    /** A Run at work, as Conductor is on `changeRequestId` and Release in the repository. */
    const working = (
      work:
        | { readonly lands: string; readonly releaseTrigger?: ReleaseTrigger; readonly calledBy?: string }
        | { readonly releases: true }
    ) =>
      Effect.gen(function* () {
        const runId = createId()

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.insert(runs).values({
              id: runId,
              workspaceId,
              teamId: team.id,
              repoBindingId,
              loopId: 'lands' in work ? 'conductor' : 'release',
              ...('lands' in work
                ? {
                    inputJson: { changeRequestId: work.lands },
                    ...(work.calledBy === undefined ? undefined : { parentRunId: work.calledBy }),
                    grantedCapabilities: ['agent_work', 'merge_change_request'],
                    ...(work.releaseTrigger === undefined
                      ? undefined
                      : {
                          contextJson: {
                            startedBy: { kind: 'person', userId: ada, attended: true } as const,
                            releaseTrigger: { trigger: work.releaseTrigger, layer: 'run' } as const
                          }
                        })
                  }
                : { inputJson: {}, role: 'release' as const }),
              // SAFETY: nothing here reads the Run's trigger.
              triggerJson: {} as never,
              // SAFETY: nor its state.
              stateJson: {} as never,
              status: 'running',
              resourceVersion: 1,
              claimable: false
            })
          )
        )

        return {
          settled: run(
            Effect.flatMap(KitmanDb, db => db.update(runs).set({ status: 'completed' }).where(eq(runs.id, runId)))
          )
        }
      })

    /** A Build started on an open ChangeRequest, which may merge as the Conductor it calls may, and still writes code. */
    const building = (changeRequestId: string) => {
      const runId = createId()

      return run(
        Effect.flatMap(KitmanDb, db =>
          db.insert(runs).values({
            id: runId,
            workspaceId,
            teamId: team.id,
            repoBindingId,
            loopId: 'build',
            inputJson: { changeRequestId },
            grantedCapabilities: ['agent_work', 'verify', 'change_request', 'call', 'merge_change_request'],
            // SAFETY: nothing here reads the Run's trigger.
            triggerJson: {} as never,
            // SAFETY: nor its state.
            stateJson: {} as never,
            status: 'running',
            resourceVersion: 1,
            claimable: false
          })
        )
      ).pipe(Effect.as(runId))
    }

    /** Gives a Run the turn to merge into `branch`. */
    const takesTurn = (runId: string, branch = 'main') =>
      run(
        Effect.flatMap(KitmanDb, db =>
          db.insert(resourceClaims).values({
            workspaceId,
            resource: mergeTurnResource(repoBindingId, branch),
            runId,
            claimedAt: toDate(wallClockMillis())
          })
        )
      )

    /** A Land Run its PM started for the Mission, which calls a Conductor. */
    const landOf = (missionId: string) =>
      Effect.gen(function* () {
        const runId = createId()

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.insert(runs).values({
              id: runId,
              workspaceId,
              teamId: team.id,
              repoBindingId,
              loopId: 'land',
              inputJson: {},
              contextJson: {
                mission: { id: missionId },
                startedBy: { kind: 'person', userId: ada, attended: true },
                releaseTrigger: { trigger: 'drain', layer: 'run' }
              },
              // SAFETY: nothing here reads the Run's trigger.
              triggerJson: {} as never,
              // SAFETY: nor its state.
              stateJson: {} as never,
              status: 'running',
              resourceVersion: 1,
              claimable: false
            })
          )
        )

        return runId
      })

    /** What a pass of the worker, `later` minutes from now, records for this repository. */
    const due = (later = 0) =>
      Effect.gen(function* () {
        const before = yield* recorded

        yield* run(releaseDrained(toDate(wallClockMillis() + later * minutes)))

        return (yield* recorded).slice(before.length)
      })

    const recorded = run(
      Effect.flatMap(KitmanDb, db =>
        db
          .select({ data: events.payloadJson, teamId: events.teamId })
          .from(events)
          .where(and(eq(events.workspaceId, workspaceId), eq(events.eventType, 'release.due')))
          .orderBy(asc(events.receivedAt))
      )
    )

    const waiting = run(
      Effect.flatMap(KitmanDb, db =>
        db.select().from(releaseDrainMerges).where(eq(releaseDrainMerges.repoBindingId, repoBindingId))
      )
    ).pipe(Effect.map(rows => rows.map(row => row.changeRequestId).toSorted()))

    const started = run(
      Effect.flatMap(KitmanDb, db =>
        db
          .select({ input: runs.inputJson, context: runs.contextJson, status: runs.status })
          .from(runs)
          .where(and(eq(runs.workspaceId, workspaceId), eq(runs.loopId, `${workspaceId}-release`)))
      )
    )

    return {
      workspaceId,
      repoBindingId,
      team,
      opened,
      merged,
      working,
      building,
      takesTurn,
      landOf,
      due,
      waiting,
      started
    }
  })

contract('Releases under the drain trigger against Postgres', () => {
  afterAll(() => runtime.dispose())

  it.effect('releases a line of merges once, when no Run lands work any more', () =>
    Effect.gen(function* () {
      const { repoBindingId, team, opened, merged, working, due, waiting, started } = yield* line('quiet')
      const [one, two, other] = [yield* opened('one'), yield* opened('two'), yield* opened('other')]
      const oneLanded = yield* working({ lands: one })
      const twoLanded = yield* working({ lands: two })

      yield* merged(one)
      yield* oneLanded.settled
      expect(yield* due()).toEqual([])

      yield* merged(two)
      expect(yield* due()).toEqual([])
      expect(yield* waiting).toEqual([one, two].toSorted())

      // Work on another branch of the repository holds nothing back.
      yield* working({ lands: yield* opened('elsewhere', 'release/1.x') })
      yield* twoLanded.settled

      const releaseWhen = { trigger: 'drain', layer: 'team' }

      expect(yield* due()).toEqual([
        { teamId: team.id, data: { drain: true, repoBindingId, releaseWhen, changeRequestIds: [one, two] } }
      ])
      expect(yield* waiting).toEqual([])
      expect(yield* started).toMatchObject([{ input: { repoBindingId }, context: { releaseTrigger: releaseWhen } }])

      // That Release still runs, so a later merge waits for it, however long it takes.
      yield* merged(other)
      expect(yield* due(24 * 60)).toEqual([])
      expect(yield* waiting).toEqual([other])
    })
  )

  it.effect('releases at the longest wait though Runs still land work, two hours unless the layer says otherwise', () =>
    Effect.gen(function* () {
      for (const [name, wait] of [
        ['ceiling', undefined],
        ['short', 15]
      ] as const) {
        const { opened, merged, working, due } = yield* line(name, 'drain', wait)
        const [first, second] = [yield* opened('first'), yield* opened('second')]

        yield* working({ lands: second })
        yield* merged(first)

        expect(yield* due((wait ?? 120) - 1)).toEqual([])
        expect(yield* due((wait ?? 120) + 1)).toMatchObject([{ data: { changeRequestIds: [first] } }])
      }
    })
  )

  it.effect('releases while a Build works on an open ChangeRequest it has not begun to land', () =>
    Effect.gen(function* () {
      const { opened, merged, building, due } = yield* line('building')
      const landed = yield* opened('landed')

      yield* building(yield* opened('continued'))
      yield* merged(landed)

      expect(yield* due()).toMatchObject([{ data: { changeRequestIds: [landed] } }])
    })
  )

  it.effect('waits for a Build once it lands its ChangeRequest through the Conductor it calls', () =>
    Effect.gen(function* () {
      const { opened, merged, working, building, due } = yield* line('build-landing')
      const [landed, continued] = [yield* opened('landed'), yield* opened('continued')]
      const conductor = yield* working({ lands: continued, calledBy: yield* building(continued) })

      yield* merged(landed)
      expect(yield* due()).toEqual([])

      yield* conductor.settled
      expect(yield* due()).toMatchObject([{ data: { changeRequestIds: [landed] } }])
    })
  )

  it.effect("waits for any Run holding the default branch's merge turn, and for no other branch's", () =>
    Effect.gen(function* () {
      for (const { name, branch, released } of [
        { name: 'turn', branch: 'main', released: false },
        { name: 'other-turn', branch: 'release/1.x', released: true }
      ]) {
        const { opened, merged, building, takesTurn, due } = yield* line(name)
        const landed = yield* opened('landed')

        yield* takesTurn(yield* building(yield* opened('continued', branch)), branch)
        yield* merged(landed)

        expect(yield* due()).toMatchObject(released ? [{ data: { changeRequestIds: [landed] } }] : [])
        expect(yield* due(121)).toHaveLength(released ? 0 : 1)
      }
    })
  )

  it.effect('waits only for merges into the default branch, under drain, that no Release holds', () =>
    Effect.gen(function* () {
      const drained = yield* line('released')
      const shipped = yield* drained.opened('shipped')
      const unshipped = yield* drained.opened('unshipped')

      yield* drained.merged(yield* drained.opened('maintenance', 'release/1.x'))
      expect(yield* drained.waiting).toEqual([])

      const releasing = yield* drained.working({ releases: true })

      yield* drained.merged(shipped)
      yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const releaseId = `${drained.workspaceId}-release`

          yield* db.insert(releases).values({
            id: releaseId,
            workspaceId: drained.workspaceId,
            teamId: drained.team.id,
            repoBindingId: drained.repoBindingId,
            tag: 'v1.0.0',
            version: '1.0.0',
            prerelease: false,
            branch: 'main',
            source: 'forge',
            state: 'read',
            publishedAt: toDate(wallClockMillis())
          })
          yield* db.insert(releaseCommits).values({ releaseId, revision: revisionOf(shipped) })
        })
      )
      yield* releasing.settled
      expect(yield* drained.due()).toEqual([])
      expect(yield* drained.waiting).toEqual([])

      yield* drained.merged(unshipped)
      yield* run(
        Effect.flatMap(ReleaseTriggers, triggers =>
          triggers.setTeam(drained.workspaceId, drained.team.id, { trigger: 'manual' })
        )
      )
      expect(yield* drained.due()).toEqual([])
      expect(yield* drained.waiting).toEqual([])

      const merging = yield* line('merging', 'merge')

      yield* merging.merged(yield* merging.opened('one'))
      expect(yield* merging.waiting).toEqual([])
    })
  )

  it.effect("takes the landing Run's own trigger over its Team's", () =>
    Effect.gen(function* () {
      const drained = yield* line('own-merge')
      const hotfix = yield* drained.opened('hotfix')

      yield* drained.working({ lands: hotfix, releaseTrigger: 'merge' })
      yield* drained.merged(hotfix)
      expect(yield* drained.waiting).toEqual([])

      const merging = yield* line('own-drain', 'merge')
      const held = yield* merging.opened('held')
      const landed = yield* merging.working({ lands: held, releaseTrigger: 'drain' })

      yield* merging.merged(held)
      yield* landed.settled
      expect(yield* merging.due()).toMatchObject([{ data: { releaseWhen: { trigger: 'drain', layer: 'run' } } }])
    })
  )

  it.effect("keeps the layer and longest wait of the trigger a Mission's Land passes on", () =>
    Effect.gen(function* () {
      for (const { layer, wait } of [
        { layer: 'mission', wait: 15 },
        { layer: 'team', wait: 20 }
      ] as const) {
        const { workspaceId, opened, merged, working, landOf, due } = yield* line(`${layer}-land`, 'merge')
        const branch = `integration/${layer}`
        const work = yield* opened('work', branch)
        const landing = yield* opened(branch)
        const missionId = `${workspaceId}-mission`
        const taskTeamId = `${workspaceId}-tasks`
        const taskId = `${workspaceId}-task`
        const now = toDate(wallClockMillis())

        yield* run(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            yield* db.insert(missions).values({
              id: missionId,
              workspaceId,
              name: layer,
              status: 'active',
              targetBranch: branch,
              ...(layer === 'mission' ? { releaseTrigger: 'drain' as const, drainMaxWaitMinutes: wait } : undefined)
            })
            yield* seedTeam(db, { workspaceId, teamId: taskTeamId, key: 'DRL' })
            yield* seedTask(db, { id: taskId, workspaceId, teamId: taskTeamId, key: 'DRL', number: 1 })
            yield* db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))
            yield* db.insert(changeRequestTasks).values({
              changeRequestId: work,
              taskId,
              workspaceId,
              linkedByActorType: 'human',
              linkedByActorId: 'ada',
              createdAt: now,
              updatedAt: now
            })

            if (layer === 'team')
              yield* (yield* ReleaseTriggers).setTeam(workspaceId, taskTeamId, {
                trigger: 'drain',
                maxWaitMinutes: wait
              })
          })
        )
        yield* merged(work)

        const conductor = yield* working({
          lands: landing,
          releaseTrigger: 'drain',
          calledBy: yield* landOf(missionId)
        })

        // Work still landing holds the Release back until the longest wait.
        yield* working({ lands: yield* opened('other') })
        yield* merged(landing)
        yield* conductor.settled

        expect(yield* due(wait - 1)).toEqual([])
        expect(yield* due(wait + 1)).toMatchObject([
          { teamId: taskTeamId, data: { releaseWhen: { trigger: 'drain', layer }, changeRequestIds: [landing] } }
        ])
      }
    })
  )

  it.effect('reads and sets the longest wait with the trigger, and drops it with any other', () =>
    Effect.gen(function* () {
      const { workspaceId, team } = yield* line('settings', 'drain', 45)

      yield* run(
        Effect.gen(function* () {
          const triggers = yield* ReleaseTriggers

          expect(yield* triggers.team(workspaceId, team.id)).toEqual({
            trigger: 'drain',
            resolved: { trigger: 'drain', layer: 'team' },
            maxWaitMinutes: 45
          })
          expect(yield* triggers.setWorkspace(workspaceId, { trigger: 'drain' })).toMatchObject({ maxWaitMinutes: 120 })
          expect(yield* triggers.setWorkspace(workspaceId, { trigger: 'drain', maxWaitMinutes: 30 })).toMatchObject({
            maxWaitMinutes: 30
          })
          expect(yield* triggers.setTeam(workspaceId, team.id, { trigger: null })).toEqual({
            trigger: null,
            resolved: { trigger: 'drain', layer: 'workspace' },
            maxWaitMinutes: 30
          })
          expect(yield* triggers.setTeam(workspaceId, team.id, { trigger: 'merge' })).toEqual({
            trigger: 'merge',
            resolved: { trigger: 'merge', layer: 'team' }
          })
        })
      )
    })
  )
})
