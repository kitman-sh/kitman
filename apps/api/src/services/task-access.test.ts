import * as Cause from 'effect/Cause'
import { describe, expect, it } from '@effect/vitest'
import { tasks } from '@kitman/db'
import * as Effect from 'effect/Effect'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError, NotFoundError } from '../http-error'
import { createDbTaskAccessModule, createTaskAccessModule, type TaskAccessTask } from './task-access'

const actor = { actorType: 'human', actorId: 'user-1', userId: 'user-1' } satisfies ActorContext

type TitledTask = TaskAccessTask & { readonly title: string }

const task: TitledTask = {
  id: 'task-1',
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  title: 'Visible task'
}

const elsewhere: TitledTask = { id: 'task-2', workspaceId: 'workspace-2', teamId: 'team-2', title: 'Other task' }

/** KIT-1 names a Task in each Workspace; the actor can read only those in `readable`. */
function moduleWith(access: 'allow' | 'forbid' = 'allow', readable: readonly string[] = ['workspace-1']) {
  const keyed = new Map([['KIT-1', [task, elsewhere]]])

  return createTaskAccessModule({
    findTask: id => (id === task.id ? Effect.succeed(task) : Effect.fail(new NotFoundError('Task not found'))),
    findTasksByKey: (key, workspaceId) =>
      Effect.succeed(
        (keyed.get(key) ?? []).filter(found => workspaceId === undefined || found.workspaceId === workspaceId)
      ),
    requireWorkspaceContentAccess: (_actor, found) =>
      access === 'allow' && readable.includes(found.workspaceId)
        ? Effect.void
        : Effect.fail(new ForbiddenError('Workspace membership required'))
  })
}

const failureOf = <A, E>(effect: Effect.Effect<A, E>) => Effect.map(Effect.flip(Effect.sandbox(effect)), Cause.squash)

describe('Task access interface', () => {
  it.effect('database adapter owns Task lookup plus Workspace authorization', () =>
    Effect.gen(function* () {
      const selectedTables: unknown[] = []

      const db = {
        select: () => ({
          from: <TableType>(table: TableType) => {
            selectedTables.push(table)

            return {
              where: () => ({
                limit: () => Effect.succeed(table === tasks ? [task] : [])
              })
            }
          }
        })
      }

      const authorizedWorkspaces: string[] = []

      // SAFETY: test double; only the members this test exercises are provided.
      const access = createDbTaskAccessModule(db as never, {
        requireWorkspaceMember: (_actor, workspaceId) =>
          Effect.sync(() => {
            authorizedWorkspaces.push(workspaceId)

            return {}
          })
      })

      expect(yield* access.require(actor, task.id)).toEqual({ task })
      expect(selectedTables).toEqual([tasks])
      expect(authorizedWorkspaces).toEqual(['workspace-1'])
    })
  )

  it.live.each([
    { actorType: 'human', actorId: 'human-1', userId: 'human-1' },
    { actorType: 'delegated_agent', actorId: 'tool-1', delegatedByUserId: 'human-1', toolName: 'Codex' },
    { actorType: 'agent', actorId: 'agent-1', agentId: 'agent-1', workspaceId: 'workspace-1' }
  ] satisfies ActorContext[])('authorizes $actorType actors through the same interface', candidate =>
    Effect.gen(function* () {
      let authorizedActor: ActorContext | undefined

      const access = createTaskAccessModule({
        findTask: () => Effect.succeed(task),
        findTasksByKey: () => Effect.succeed([]),
        requireWorkspaceContentAccess: received => {
          authorizedActor = received

          return Effect.void
        }
      })

      yield* access.require(candidate, task.id)
      expect(authorizedActor).toBe(candidate)
    })
  )

  it.effect("resolves a key in the actor's Workspace, else the one Task it names that the actor can read", () =>
    Effect.gen(function* () {
      const inWorkspace = { ...actor, workspaceId: 'workspace-2' }

      expect(yield* moduleWith().requireRef(actor, 'kit-1')).toEqual({ task })
      expect(yield* moduleWith().requireRef(actor, task.id)).toEqual({ task })
      expect(yield* moduleWith('allow', ['workspace-2']).requireRef(inWorkspace, 'KIT-1')).toEqual({
        task: elsewhere
      })
    })
  )

  it.effect('answers a key that names no readable Task, or one in each of two Workspaces, as missing', () =>
    Effect.gen(function* () {
      expect(yield* failureOf(moduleWith().requireRef(actor, 'KIT-9'))).toBeInstanceOf(NotFoundError)
      expect(yield* failureOf(moduleWith('forbid').requireRef(actor, 'KIT-1'))).toBeInstanceOf(NotFoundError)
      expect(
        yield* failureOf(moduleWith('allow', ['workspace-1', 'workspace-2']).requireRef(actor, 'KIT-1'))
      ).toMatchObject({ message: 'KIT-1 names a Task in more than one Workspace; use its id' })
    })
  )

  it.effect('returns the Task after authorization', () =>
    Effect.gen(function* () {
      expect(yield* moduleWith().require(actor, task.id)).toEqual({ task })
    })
  )

  it.effect('hides mismatched workspace and team identities as missing Task data', () =>
    Effect.gen(function* () {
      expect(
        Cause.squash(yield* Effect.flip(Effect.sandbox(moduleWith().require(actor, task.id, { workspaceId: 'other' }))))
      ).toMatchObject({ message: expect.stringContaining('Task not found') })
      expect(
        Cause.squash(yield* Effect.flip(Effect.sandbox(moduleWith().require(actor, task, { teamId: 'other' }))))
      ).toMatchObject({ message: expect.stringContaining('Task not found') })
    })
  )

  it.effect('opens a Task with no Team to its Workspace', () =>
    Effect.gen(function* () {
      const teamless = { ...task, teamId: null }

      expect(yield* moduleWith().require(actor, teamless)).toEqual({ task: teamless })
    })
  )

  it.effect('redacts forbidden references', () =>
    Effect.gen(function* () {
      type Reference = { redacted: boolean; taskId: string; title?: string }

      expect(
        yield* moduleWith('forbid').reference<Reference>(actor, task, {
          visible: value => ({ redacted: false, taskId: value.id, title: value.title }),
          redacted: value => ({ redacted: true, taskId: value.id })
        })
      ).toEqual({ redacted: true, taskId: task.id })
    })
  )
})
