import { beforeAll, expect, it } from '@effect/vitest'
import { createId, type BaseBranchLayer, type RunStatus } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import type { JsonObject } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { branchSyncs, milestones, missions, repoBindings, runJournalClocks, runs, tasks } from '@kitman/db'
import { seedTask } from '@kitman/db/test-tasks'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { behindBranchOf, syncDueBranches, type BranchReader } from './branch-sync'
import { syncBranchesAnewIn } from './branch-sync-records'
import { KitmanDb } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { ProgramRunStore } from './program-run.store'
import { contract, createProgramRunHarness } from './program-run.store.test-support'
import { runSettledEventIn } from './run-events'

const { id, workspaceId, teamId, run, failure } = createProgramRunHarness('branch-sync')

const repoBindingId = `${id}-repo`

const repository = { id: repoBindingId, workspaceId, teamId }

const syncLoop = 'sync-branch'

/** The forge's branches by name, and each commit's parents. */
const heads = new Map([['master', 'master-1']])

const parents = new Map<string, readonly string[]>()

const descends = (revision: string, ancestor: string): boolean =>
  revision === ancestor || (parents.get(revision) ?? []).some(parent => descends(parent, ancestor))

const commit = (branch: string, revision: string, ...also: readonly string[]) => {
  const head = heads.get(branch)

  parents.set(revision, [...(head === undefined ? [] : [head]), ...also])
  heads.set(branch, revision)
}

const writer: BranchReader = {
  branchHead: ({ branch }) => Effect.sync(() => heads.get(branch) ?? null),
  contains: ({ revision, ancestor }) => Effect.sync(() => descends(revision, ancestor))
}

const forges = { changeRequests: () => Effect.succeed(writer) }

const sweep = run(Effect.suspend(() => syncDueBranches(forges)))

const behind = (branch: string, from = 'master', scope: { readonly missionId?: string } = {}) =>
  run(Effect.flatMap(KitmanDb, db => behindBranchOf(db, writer, repository, [{ branch, from, ...scope }])))

const syncOf = (branch: string) =>
  run(
    Effect.flatMap(KitmanDb, db =>
      Effect.map(db.select().from(branchSyncs).where(eq(branchSyncs.branch, branch)), ([row]) => row)
    )
  )

const syncRuns = (branch: string) =>
  run(
    Effect.flatMap(KitmanDb, db =>
      Effect.map(db.select().from(runs).where(eq(runs.branch, branch)), rows =>
        rows.filter(row => row.loopId === syncLoop)
      )
    )
  )

const settle = (branch: string, status: RunStatus, output?: JsonObject) =>
  run(
    Effect.flatMap(KitmanDb, db =>
      db.transaction(tx =>
        Effect.gen(function* () {
          const [sync] = yield* tx
            .select({ runId: branchSyncs.runId })
            .from(branchSyncs)
            .where(eq(branchSyncs.branch, branch))

          const [settled] = yield* tx
            .update(runs)
            .set({
              status,
              completedAt: toDate(wallClockMillis()),
              ...(output === undefined ? undefined : { outputJson: output })
            })
            .where(eq(runs.id, sync?.runId ?? ''))
            .returning()

          if (settled === undefined) return yield* Effect.die(`No sync Run of ${branch}`)
          yield* runSettledEventIn(tx, settled)
        })
      )
    )
  )

/** Moves the branch's last look and sync into the past, as hours going by does. */
const hoursPass = (branch: string) =>
  run(
    Effect.flatMap(KitmanDb, db => {
      const before = toDate(wallClockMillis() - 2 * 60 * 60 * 1000)

      return Effect.gen(function* () {
        const [row] = yield* db.select().from(branchSyncs).where(eq(branchSyncs.branch, branch))

        yield* db
          .update(branchSyncs)
          .set({
            checkedAt: before,
            ...(row?.syncedAt == null ? undefined : { syncedAt: before }),
            ...(row?.requestedAt == null ? undefined : { requestedAt: before })
          })
          .where(eq(branchSyncs.branch, branch))
      })
    })
  )

let number = 100

const taskIn = (missionId: string | null, milestoneId: string | null = null) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const taskId = createId()

    yield* seedTask(db, { id: taskId, workspaceId, teamId, key: 'GRT', number: ++number, title: 'Work' })
    yield* db.update(tasks).set({ missionId, milestoneId }).where(eq(tasks.id, taskId))

    return taskId
  })

const missionOn = (branch: string, status: 'active' | 'paused' = 'active') =>
  run(
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const missionId = createId()

      yield* db
        .insert(missions)
        .values({ id: missionId, workspaceId, name: branch, status, targetBranch: branch, leadId: 'user-1' })

      return { missionId, taskId: yield* taskIn(missionId) }
    })
  )

/** Makes `branch` from the default branch, which then gets work the branch lacks. */
const leftBehind = (branch: string) => {
  heads.set(branch, heads.get('master') ?? '')
  commit(branch, `${branch}-work`)
  commit('master', `master-after-${branch}`)
}

/** A Run that starts from `branch` and waits on the clock `name`. */
const waitingRun = (branch: string, baseBranchLayer: BaseBranchLayer, name: string) =>
  run(
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const store = yield* ProgramRunStore

      const waiting = yield* store.admit({
        workspaceId,
        teamId,
        loop: `${id}-hello`,
        input: {},
        actor: { actorType: 'human', actorId: 'user-1' },
        requestedByUserId: 'user-1'
      })

      yield* db.update(runs).set({ repoBindingId, baseBranch: branch, baseBranchLayer }).where(eq(runs.id, waiting.id))
      yield* db.insert(runJournalClocks).values({
        runId: waiting.id,
        name,
        deferredName: `DurableClock/${name}`,
        firesAt: toDate(wallClockMillis() + 60_000)
      })

      return waiting.id
    })
  )

const waitsFor = (runId: string) =>
  run(
    Effect.map(
      Effect.flatMap(ProgramRunStore, store => store.waiting(runId)),
      waiting => waiting.filter(entry => entry.kind === 'clock')
    )
  )

const deploySync = (when: readonly JsonObject[]) =>
  deployedLoop({
    workspaceId,
    digest: digestSha256(`${id}:sync:${when.length}`, 'hex'),
    loopSlug: syncLoop,
    manifest: {
      id: syncLoop,
      capabilities: ['agent_work'],
      checkout: 'write',
      when: [...when],
      input: {
        type: 'object',
        properties: {
          branch: { type: 'string' },
          base: { type: 'string' },
          repoBindingId: { type: 'string' },
          lead: { type: 'string' },
          syncsBranch: { type: 'boolean' }
        },
        required: ['branch']
      }
    },
    bundle: `sync-${when.length}`,
    deployedForUserId: 'user-1'
  })

const startsSync = [{ event: 'branch.behind', input: { branch: 'branch', repoBindingId: 'repository' } }]

contract('keeping integration branches up to date, against Postgres', () => {
  beforeAll(() => Effect.runPromise(run(deploySync(startsSync))))

  it.live("syncs an active Mission's branch within the hour with no Build and no PM, on the branch itself", () =>
    Effect.gen(function* () {
      const branch = 'integration/quiet'
      const { missionId } = yield* missionOn(branch)
      leftBehind(branch)

      yield* sweep
      yield* sweep

      const started = yield* syncRuns(branch)

      expect(started).toHaveLength(1)
      expect(started[0]).toMatchObject({
        status: 'running',
        branch,
        baseBranch: 'master',
        headRevision: `origin/${branch}`,
        inputJson: { branch, base: 'master', syncsBranch: true, lead: 'user-1' },
        contextJson: { mission: { id: missionId } }
      })

      yield* settle(branch, 'completed', { status: 'synced', base: heads.get('master') ?? '' })
      commit(branch, 'quiet-synced', heads.get('master') ?? '')
      commit('master', 'master-moved-on')
      yield* sweep
      expect(yield* syncRuns(branch)).toHaveLength(1)

      yield* hoursPass(branch)
      yield* sweep
      expect(yield* syncRuns(branch)).toHaveLength(2)
    })
  )

  it.live("starts nothing for a level branch, a branch nobody made yet, or a paused Mission's", () =>
    Effect.gen(function* () {
      yield* missionOn('integration/level')
      yield* missionOn('integration/unmade')
      yield* missionOn('integration/paused', 'paused')
      leftBehind('integration/paused')
      heads.set('integration/level', heads.get('master') ?? '')

      yield* sweep

      expect((yield* syncOf('integration/level'))?.syncedAt).toBeInstanceOf(Date)
      expect(yield* syncRuns('integration/level')).toEqual([])
      expect(yield* syncRuns('integration/unmade')).toEqual([])
      expect(yield* syncOf('integration/paused')).toBeUndefined()
    })
  )

  it.live('leaves a branch another Run works on to that Run, unless a Build waits for it', () =>
    Effect.gen(function* () {
      const branch = 'integration/landing'
      yield* missionOn(branch)
      leftBehind(branch)

      const landing = yield* run(
        Effect.flatMap(ProgramRunStore, store =>
          store.admit({
            workspaceId,
            teamId,
            loop: `${id}-hello`,
            input: {},
            actor: { actorType: 'human', actorId: 'user-1' },
            requestedByUserId: 'user-1'
          })
        )
      )

      yield* run(Effect.flatMap(KitmanDb, db => db.update(runs).set({ branch }).where(eq(runs.id, landing.id))))

      yield* sweep
      expect(yield* syncRuns(branch)).toEqual([])

      expect(yield* behind(branch)).toContain(`${branch} is behind master`)
      expect(yield* syncRuns(branch)).toHaveLength(1)
    })
  )

  it.live("syncs a Milestone's branch with its Mission's, and that with the default branch", () =>
    Effect.gen(function* () {
      const { missionId } = yield* missionOn('integration/mission')
      const milestoneId = createId()

      yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          yield* db
            .insert(milestones)
            .values({ id: milestoneId, missionId, name: 'First', position: 1, targetBranch: 'integration/milestone' })
          yield* taskIn(missionId, milestoneId)
        })
      )
      leftBehind('integration/mission')
      heads.set('integration/milestone', heads.get('integration/mission') ?? '')
      commit('integration/mission', 'mission-moved')

      yield* sweep

      expect(yield* syncRuns('integration/mission')).toMatchObject([{ baseBranch: 'master' }])
      expect(yield* syncRuns('integration/milestone')).toMatchObject([{ baseBranch: 'integration/mission' }])
      expect(yield* syncOf('integration/milestone')).toMatchObject({ missionId, milestoneId })
    })
  )

  it.live('syncs the branch of an open epic, and no longer once the epic is done', () =>
    Effect.gen(function* () {
      const open = yield* run(taskIn(null))
      const done = yield* run(taskIn(null))

      for (const [epicTaskId, branch] of [
        [open, 'epic/open'],
        [done, 'epic/done']
      ] as const) {
        leftBehind(branch)
        yield* run(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const store = yield* ProgramRunStore

            const build = yield* store.admit({
              workspaceId,
              teamId,
              loop: `${id}-hello`,
              input: {},
              actor: { actorType: 'human', actorId: 'user-1' },
              requestedByUserId: 'user-1'
            })

            yield* db
              .update(runs)
              .set({
                baseBranch: branch,
                baseBranchLayer: 'epic',
                inputJson: { epic: { taskId: epicTaskId } },
                status: 'completed'
              })
              .where(eq(runs.id, build.id))
          })
        )
      }

      yield* run(
        Effect.flatMap(KitmanDb, db => db.update(tasks).set({ stateCategory: 'completed' }).where(eq(tasks.id, done)))
      )

      yield* sweep

      expect(yield* syncRuns('epic/open')).toMatchObject([{ baseBranch: 'master' }])
      expect(yield* syncOf('epic/open')).toMatchObject({ epicTaskId: open })
      expect(yield* syncRuns('epic/done')).toEqual([])
    })
  )

  it.live('holds a Build until the branch is synced, naming the Run, and asks for one sync however many wait', () =>
    Effect.gen(function* () {
      const branch = 'integration/held'
      const { missionId } = yield* missionOn(branch)
      leftBehind(branch)

      const [first, second] = yield* Effect.all(
        [behind(branch, 'master', { missionId }), behind(branch, 'master', { missionId })],
        { concurrency: 2 }
      )

      const [sync, ...others] = yield* syncRuns(branch)

      expect(others).toEqual([])
      expect(first).toBe(`${branch} is behind master, so work waits until Kitman has taken it in, in Run ${sync?.id}`)
      expect(second).toBe(first)

      const onMission = yield* waitingRun(branch, 'milestone', 'kitman:target-branch/unconfirmed/2')
      const elsewhere = yield* waitingRun(branch, 'change_request', 'post/unconfirmed/1')
      const napping = yield* waitingRun(branch, 'milestone', 'nap')

      expect(yield* waitsFor(onMission)).toMatchObject([
        { kind: 'clock', behind: { branch, base: 'master', runId: sync?.id } }
      ])
      expect((yield* waitsFor(elsewhere))[0]).not.toHaveProperty('behind')
      expect((yield* waitsFor(napping))[0]).not.toHaveProperty('behind')

      yield* settle(branch, 'completed', { status: 'synced', base: heads.get('master') ?? '' })
      expect((yield* waitsFor(onMission))[0]).not.toHaveProperty('behind')

      expect(yield* behind(branch, 'master', { missionId })).toBeUndefined()
    })
  )

  it.live('asks nobody again about a conflict left to a person, until they merged it or the Mission starts anew', () =>
    Effect.gen(function* () {
      const branch = 'integration/conflicted'
      const { missionId } = yield* missionOn(branch)
      leftBehind(branch)

      yield* behind(branch, 'master', { missionId })
      yield* settle(branch, 'completed', { status: 'left', reason: 'a.ts conflicts' })
      yield* hoursPass(branch)

      expect(yield* behind(branch, 'master', { missionId })).toContain('a.ts conflicts')
      yield* hoursPass(branch)
      yield* sweep
      expect(yield* syncRuns(branch)).toHaveLength(1)

      const conflicted = heads.get('master') ?? ''
      commit('master', 'master-past-the-conflict')
      commit(branch, 'merged-by-hand', conflicted)
      yield* behind(branch, 'master', { missionId })
      expect(yield* syncRuns(branch)).toHaveLength(2)

      yield* settle(branch, 'completed', { status: 'left', reason: 'b.ts conflicts' })
      yield* run(Effect.flatMap(KitmanDb, db => syncBranchesAnewIn(db, { kind: 'mission', id: missionId })))
      yield* sweep
      expect(yield* syncRuns(branch)).toHaveLength(3)
    })
  )

  it.live('syncs again before the next Build once the Mission starts anew, though it was synced moments ago', () =>
    Effect.gen(function* () {
      const branch = 'integration/resumed'
      const { missionId } = yield* missionOn(branch)
      heads.set(branch, heads.get('master') ?? '')

      expect(yield* behind(branch, 'master', { missionId })).toBeUndefined()
      commit('master', 'master-after-resumed')
      expect(yield* behind(branch, 'master', { missionId })).toBeUndefined()

      yield* run(Effect.flatMap(KitmanDb, db => syncBranchesAnewIn(db, { kind: 'mission', id: missionId })))
      expect(yield* behind(branch, 'master', { missionId })).toContain('is behind master')
    })
  )

  it.live('tries a sync that failed again after a while, not at once', () =>
    Effect.gen(function* () {
      const branch = 'integration/failed'
      yield* missionOn(branch)
      leftBehind(branch)

      yield* behind(branch)
      yield* settle(branch, 'failed')
      expect(yield* behind(branch)).toContain('Its Run ended failed')
      expect(yield* syncRuns(branch)).toHaveLength(1)

      yield* hoursPass(branch)
      yield* behind(branch)
      expect(yield* syncRuns(branch)).toHaveLength(2)
    })
  )

  it.live("takes no branch Kitman does not keep, and stands in no other Run's way", () =>
    Effect.gen(function* () {
      const branch = 'integration/shared'
      yield* missionOn(branch)
      leftBehind(branch)
      yield* sweep

      const admit = (loop: string, input: JsonObject) =>
        Effect.flatMap(ProgramRunStore, store =>
          store.admit({
            workspaceId,
            teamId,
            loop,
            input,
            actor: { actorType: 'human', actorId: 'user-1' },
            requestedByUserId: 'user-1'
          })
        )

      expect(yield* failure(admit(syncLoop, { branch: 'master' }))).toBe('loop_input_invalid')

      const other = yield* run(admit(`${id}-hello`, { branch, syncsBranch: true }))

      const [row] = yield* run(Effect.flatMap(KitmanDb, db => db.select().from(runs).where(eq(runs.id, other.id))))

      expect(row).toMatchObject({ baseBranch: branch, headRevision: null })
      expect(row?.branch).not.toBe(branch)
      expect(row?.inputJson).not.toHaveProperty('syncsBranch')
    })
  )

  it.live('asks for no sync on a plain git remote', () =>
    Effect.gen(function* () {
      const branch = 'integration/plain'
      yield* missionOn(branch)
      leftBehind(branch)

      const set = (provider: 'gitlab' | 'generic_git') =>
        run(
          Effect.flatMap(KitmanDb, db =>
            db.update(repoBindings).set({ provider }).where(eq(repoBindings.id, repoBindingId))
          )
        )

      yield* set('generic_git')
      yield* sweep.pipe(Effect.ensuring(set('gitlab')))
      expect(yield* syncOf(branch)).toBeUndefined()
    })
  )

  it.live('says so when no Loop takes the sync, and still starts nothing from the old branch', () =>
    Effect.gen(function* () {
      const branch = 'integration/no-loop'
      yield* missionOn(branch)
      leftBehind(branch)
      yield* run(deploySync([]))

      expect(yield* behind(branch)).toContain('no Loop starts on branch.behind')
    })
  )
})
