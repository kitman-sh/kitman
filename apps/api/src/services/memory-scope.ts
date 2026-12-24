import { MemoryScopes, type MemoryScope } from '@kitman/core'
import { memories, repoBindings, teams, tasks } from '@kitman/db'
import { and, desc, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { NotFoundError } from '../http-error'
import type { DbValue } from '../infra/db'
import type { ContextInvalidationChange } from './context-pack-invalidation'
import type { DomainChangeInvalidation } from './domain-change'
import { createMemorySubjectModule } from './memory-subject'

type MemoryScopeDb = Pick<DbValue, 'select'>

type MemoryRow = typeof memories.$inferSelect

export type MemoryScopeRef = { readonly scopeType: MemoryScope; readonly scopeId: string }

export function toMemoryScope(scope: string): MemoryScope {
  const known = MemoryScopes.find(candidate => candidate === scope)

  if (known !== undefined) return known
  throw new Error(`Invalid stored Memory scope: ${scope}`)
}

/** What a Memory's scope points at, which live events it raises and which ContextPacks it reaches. */
export function createMemoryScopeModule(db: MemoryScopeDb) {
  const subjects = createMemorySubjectModule(db)

  const findTeam = (teamId: string, workspaceId: string) =>
    Effect.gen(function* () {
      const rows = yield* db
        .select({ id: teams.id, workspaceId: teams.organizationId, name: teams.name })
        .from(teams)
        .where(and(eq(teams.organizationId, workspaceId), eq(teams.id, teamId)))
        .limit(100)

      const team = rows.find(row => row.id === teamId && row.workspaceId === workspaceId)

      if (!team) return yield* new NotFoundError('Team not found')

      return team
    })

  const findRepository = (repoBindingId: string, workspaceId: string) =>
    Effect.gen(function* () {
      const rows = yield* db
        .select({ id: repoBindings.id })
        .from(repoBindings)
        .where(and(eq(repoBindings.workspaceId, workspaceId), eq(repoBindings.id, repoBindingId)))
        .limit(100)

      const repository = rows.find(row => row.id === repoBindingId)

      if (!repository) return yield* new NotFoundError('Repository not found')

      return repository
    })

  const findTask = (source: MemoryScopeDb, taskId: string, workspaceId: string) =>
    Effect.gen(function* () {
      const rows = yield* source
        .select()
        .from(tasks)
        .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.id, taskId)))
        .limit(100)

      const item = rows.find(row => row.id === taskId && row.workspaceId === workspaceId)

      if (!item) return yield* new NotFoundError('Task not found')

      return item
    })

  const target = (workspaceId: string, scopeType: MemoryScope, scopeId: string) =>
    Effect.gen(function* () {
      switch (scopeType) {
        case 'workspace':
          if (scopeId !== workspaceId) return yield* new NotFoundError('Workspace not found')

          return { id: workspaceId }
        case 'repository':
          return yield* findRepository(scopeId, workspaceId)
        // A Loop is referenced by its id and a Kit by its name, which resolve through the layers when a Run starts.
        case 'loop':
        case 'kit':
          return { id: scopeId }
        case 'team':
          return yield* findTeam(scopeId, workspaceId)
        case 'task':
          return yield* findTask(db, scopeId, workspaceId)
        case 'vision':
        case 'mission':
          return yield* subjects.find(workspaceId, scopeType, scopeId, undefined)
      }
    })

  const eventScope = (workspaceId: string, scopeType: string, scopeId: string) =>
    Effect.gen(function* () {
      if (scopeType === 'team') return { teamId: scopeId }

      if (scopeType === 'task') {
        const item = yield* findTask(db, scopeId, workspaceId)

        return item.teamId === null ? { taskId: item.id } : { teamId: item.teamId, taskId: item.id }
      }

      return {}
    })

  /** The ContextPacks an accepted or deprecated Memory invalidates: none for a taste, which no Task's pack carries. */
  const reach = (tx: MemoryScopeDb, memory: MemoryRow, change: ContextInvalidationChange, time: Date) =>
    Effect.gen(function* () {
      if (memory.kind === 'taste') return []

      const teamInvalidation = (teamId: string): DomainChangeInvalidation => ({
        kind: 'team',
        workspaceId: memory.workspaceId,
        teamId,
        change,
        time
      })

      if (memory.scopeType === 'task') {
        const task = yield* findTask(tx, memory.scopeId, memory.workspaceId)

        return [{ kind: 'task', task, change, time }] satisfies DomainChangeInvalidation[]
      }

      if (memory.scopeType === 'team') return [teamInvalidation(memory.scopeId)]

      // The Workspace's repositories, Loops and Kits serve every Team.
      if (
        memory.scopeType === 'workspace' ||
        memory.scopeType === 'repository' ||
        memory.scopeType === 'loop' ||
        memory.scopeType === 'kit'
      ) {
        const inWorkspace = yield* tx
          .select({ id: teams.id })
          .from(teams)
          .where(eq(teams.organizationId, memory.workspaceId))
          .limit(1000)

        return inWorkspace.map(team => teamInvalidation(team.id))
      }

      return []
    })

  const applicableScopes = (input: {
    readonly workspaceId: string
    readonly teamId: string | undefined
    readonly taskId: string
    readonly kitNames: readonly string[]
    readonly repoBindingId?: string | undefined
    readonly loopId?: string | undefined
  }): readonly MemoryScopeRef[] => [
    { scopeType: 'workspace', scopeId: input.workspaceId },
    ...(input.repoBindingId === undefined ? [] : [{ scopeType: 'repository' as const, scopeId: input.repoBindingId }]),
    ...(input.loopId === undefined ? [] : [{ scopeType: 'loop' as const, scopeId: input.loopId }]),
    ...input.kitNames.map(name => ({ scopeType: 'kit' as const, scopeId: name })),
    ...(input.teamId === undefined ? [] : [{ scopeType: 'team' as const, scopeId: input.teamId }]),
    { scopeType: 'task', scopeId: input.taskId }
  ]

  /** Accepted rule Memory of each scope, newest first, in the order of `scopes`. */
  const acceptedMemory = (workspaceId: string, scopes: readonly MemoryScopeRef[]) =>
    Effect.forEach(scopes, ({ scopeType, scopeId }) =>
      db
        .select()
        .from(memories)
        .where(
          and(
            eq(memories.workspaceId, workspaceId),
            eq(memories.status, 'accepted'),
            eq(memories.kind, 'rule'),
            eq(memories.scopeType, scopeType),
            eq(memories.scopeId, scopeId)
          )
        )
        .orderBy(desc(memories.createdAt), desc(memories.id))
        .limit(100)
    ).pipe(Effect.map(groups => groups.flat()))

  return { target, eventScope, reach, applicableScopes, acceptedMemory } as const
}
