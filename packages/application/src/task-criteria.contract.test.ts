import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import type { JsonValue } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  changeRequests,
  changeRequestTasks,
  loopInputDefaults,
  members,
  organizations,
  repoBindings,
  runs,
  teams,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TaskCommands, TeamCommands } from '@kitman/tasks/application'
import { UserId, type Actor, type Task } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { admitIn } from './program-run.store'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const workspaceId = `task-criteria-${process.pid}-${wallClockMillis()}-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const admission = TaskEventAdmissionLive.pipe(
  Layer.provide(Layer.merge(database, NotificationsPgLive.pipe(Layer.provide(client))))
)

const runtime = ManagedRuntime.make(
  Layer.mergeAll(database, NotificationsPgLive, TasksLive.pipe(Layer.provide(admission))).pipe(
    Layer.provideMerge(client)
  )
)

const ada = UserId.make(`${workspaceId}-ada`)

const bo = UserId.make(`${workspaceId}-bo`)

const manifest = (id: string, input: { readonly [field: string]: { readonly type: string } }) => ({
  id,
  capabilities: [],
  checkout: 'none',
  input: { type: 'object', properties: { taskId: { type: 'string' }, ...input } }
})

// The SDK emits a named Effect Input struct as a `$ref` into `$defs`.
const namedInputManifest = (id: string) => ({
  id,
  capabilities: [],
  checkout: 'none',
  input: {
    $ref: '#/$defs/Input',
    $defs: {
      Input: {
        type: 'object',
        properties: {
          taskId: { type: 'string' },
          words: { type: 'string' },
          taskCriteria: { type: 'array', items: { type: 'string' } }
        },
        required: ['words', 'taskCriteria']
      }
    }
  }
})

// The SDK emits a union of tagged Effect structs as `anyOf`.
const unionInputManifest = (id: string) => ({
  id,
  capabilities: [],
  checkout: 'none',
  input: {
    anyOf: [
      { $ref: '#/$defs/Input' },
      {
        type: 'object',
        properties: {
          _tag: { type: 'string', enum: ['B'] },
          taskCriteria: { type: 'array', items: { type: 'string' } }
        },
        required: ['_tag', 'taskCriteria']
      }
    ],
    $defs: {
      Input: {
        type: 'object',
        properties: {
          _tag: { type: 'string', enum: ['A'] },
          words: { type: 'string' },
          taskCriteria: { type: 'array', items: { type: 'string' } }
        },
        required: ['_tag', 'words']
      }
    }
  }
})

contract('a Run given its Task’s acceptance criteria', () => {
  afterAll(() => runtime.dispose())

  it.effect('sets taskCriteria for a Loop that declares it, from a workspace-visible Team’s Task', () =>
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const now = toDate(wallClockMillis())

          yield* db.insert(organizations).values({ id: workspaceId, name: 'Scope', slug: workspaceId, createdAt: now })

          for (const id of [ada, bo]) {
            yield* db.insert(users).values({ id, name: id, email: `${id}@example.com` })
            yield* db
              .insert(members)
              .values({ id: `${id}-member`, organizationId: workspaceId, userId: id, createdAt: now })
          }

          for (const declared of [
            manifest('review', { taskCriteria: { type: 'array' } }),
            manifest('errand', {}),
            namedInputManifest('named'),
            unionInputManifest('unioned')
          ])
            yield* deployedLoop({
              workspaceId,
              deployedForUserId: ada,
              digest: digestSha256(`${workspaceId}:${declared.id}`, 'hex'),
              loopSlug: declared.id,
              manifest: declared,
              bundle: declared.id
            })

          const actor: Actor = { type: 'human', id: ada }
          const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name: 'Scope', member: ada, actor })
          const commands = yield* TaskCommands

          const newTask = (title: string, acceptanceCriteria?: readonly string[]) =>
            commands.create({
              workspaceId,
              teamId: team.id,
              title,
              origin: { kind: 'manual' },
              actor,
              ...(acceptanceCriteria === undefined ? undefined : { acceptanceCriteria })
            })

          const inputOf = (
            loop: string,
            task: Task | undefined,
            requester: UserId = ada,
            named: { readonly changeRequestId?: string; readonly deliveredBy?: string } = {}
          ) =>
            Effect.gen(function* () {
              const admitted = yield* db.transaction(tx =>
                admitIn(tx, {
                  workspaceId,
                  teamId: team.id,
                  loop,
                  input: { words: 'Review it', taskCriteria: ['Made up by the caller'], ...named },
                  ...(task === undefined ? undefined : { taskId: task.id }),
                  actor: { actorType: 'human', actorId: requester },
                  requestedByUserId: requester
                })
              )

              const [row] = yield* db.select({ input: runs.inputJson }).from(runs).where(eq(runs.id, admitted.id))

              return row?.input
            })

          const listed = yield* newTask('Sign in', ['Signs in', '  ', '  Remembers the user  '])
          const given = { words: 'Review it', taskCriteria: ['Signs in', 'Remembers the user'] }

          expect(yield* inputOf('review', listed)).toEqual(given)
          expect(yield* inputOf('review', yield* newTask('Sign out'))).toEqual({ words: 'Review it', taskCriteria: [] })
          expect(yield* inputOf('review', yield* newTask('Sign off', [' ', '']))).toEqual({
            words: 'Review it',
            taskCriteria: []
          })
          expect(yield* inputOf('review', undefined)).toEqual({ words: 'Review it' })
          expect(yield* inputOf('errand', listed)).toEqual({ words: 'Review it' })
          expect(yield* inputOf('named', listed)).toEqual(given)
          expect(yield* inputOf('unioned', listed)).toEqual(given)
          expect(yield* inputOf('unioned', yield* newTask('Sign up', [' ']))).toEqual({
            words: 'Review it',
            taskCriteria: []
          })
          expect(yield* inputOf('unioned', undefined)).toEqual({ words: 'Review it' })
          expect(yield* Effect.flip(inputOf('named', undefined))).toMatchObject({ code: 'loop_input_invalid' })
          expect(yield* inputOf('review', listed, bo)).toEqual(given)

          const other = yield* (yield* TeamCommands).create({ workspaceId, name: 'Other', creator: ada, actor })

          const childOf = (
            parentTeam: string,
            called: { readonly loop: string; readonly input: JsonValue; readonly byId?: boolean } = {
              loop: 'review',
              input: { words: 'Review it' }
            }
          ) =>
            Effect.gen(function* () {
              const parent = yield* db.transaction(tx =>
                admitIn(tx, {
                  workspaceId,
                  teamId: parentTeam,
                  loop: 'errand',
                  input: { words: 'Start it' },
                  actor: { actorType: 'human', actorId: ada },
                  requestedByUserId: ada
                })
              )

              const child = yield* db.transaction(tx =>
                admitIn(tx, {
                  workspaceId,
                  teamId: parentTeam,
                  loop: called.loop,
                  input: called.input,
                  taskId: listed.id,
                  actor: { actorType: 'human', actorId: ada },
                  requestedByUserId: ada,
                  parent: {
                    runId: parent.id,
                    deferredName: called.loop,
                    granted: [],
                    ...(called.byId === true ? { byId: true } : undefined)
                  }
                })
              )

              const [row] = yield* db
                .select({ input: runs.inputJson, sources: runs.inputSourcesJson })
                .from(runs)
                .where(eq(runs.id, child.id))

              return called.byId === true ? row : row?.input
            })

          expect(yield* childOf(team.id)).toEqual(given)
          expect(yield* childOf(other.id)).toEqual(given)
          expect(yield* childOf(team.id, { loop: 'unioned', input: { words: 'Review it' } })).toEqual(given)

          yield* db.insert(loopInputDefaults).values({
            workspaceId,
            loopSlug: 'named',
            valuesJson: { taskCriteria: 'Set long ago' },
            changedByUserId: ada
          })

          expect(
            yield* childOf(team.id, {
              loop: 'named',
              input: { words: 'Review it', taskCriteria: 'Made up by the caller' },
              byId: true
            })
          ).toEqual({ input: given, sources: [{ field: 'words', layer: 'run' }] })

          const repoBindingId = `${workspaceId}-repo`
          const changeRequestId = `${workspaceId}-cr`

          yield* db.insert(repoBindings).values({
            id: repoBindingId,
            workspaceId,
            teamId: team.id,
            provider: 'gitlab',
            host: 'gitlab.com',
            owner: workspaceId,
            name: 'platform',
            defaultTargetBranch: 'main',
            createdAt: now,
            updatedAt: now
          })
          yield* db.insert(changeRequests).values({
            id: changeRequestId,
            workspaceId,
            teamId: team.id,
            repoBindingId,
            provider: 'gitlab',
            host: 'gitlab.com',
            owner: workspaceId,
            repositoryName: 'platform',
            providerRepositoryId: '42',
            url: 'https://gitlab.com/acme/platform/-/merge_requests/7',
            externalId: '7',
            title: 'Sign in',
            sourceBranch: 'feature/sign-in',
            targetBranch: 'main',
            status: 'open',
            lastObservedAt: now,
            createdByActorType: 'human',
            createdByActorId: ada,
            createdAt: now,
            updatedAt: now
          })

          const reviewing = { changeRequestId }

          expect(yield* inputOf('review', listed, ada, reviewing)).toEqual({ words: 'Review it', changeRequestId })

          expect(yield* inputOf('review', listed, ada, { deliveredBy: changeRequestId })).toEqual({
            words: 'Review it',
            deliveredBy: changeRequestId
          })

          yield* db.insert(changeRequestTasks).values({
            changeRequestId,
            taskId: listed.id,
            workspaceId,
            linkedByActorType: 'human',
            linkedByActorId: ada,
            createdAt: now,
            updatedAt: now
          })

          expect(yield* inputOf('review', listed, ada, reviewing)).toEqual({ ...given, changeRequestId })
          expect(yield* inputOf('review', listed, ada, { deliveredBy: changeRequestId })).toEqual({
            ...given,
            deliveredBy: changeRequestId
          })
          expect(
            yield* inputOf('review', listed, ada, { changeRequestId, deliveredBy: `${workspaceId}-other-cr` })
          ).toEqual({ words: 'Review it', changeRequestId, deliveredBy: `${workspaceId}-other-cr` })
          expect(
            yield* Effect.flip(inputOf('named', listed, ada, { deliveredBy: `${workspaceId}-other-cr` }))
          ).toMatchObject({ code: 'loop_input_invalid' })

          yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, team.id))

          expect(yield* inputOf('review', listed, ada)).toEqual({ words: 'Review it' })
          expect(yield* childOf(team.id)).toEqual({ words: 'Review it' })
        })
      )
    )
  )
})
