import { currentDate } from './clock'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import {
  canSeeSavedView,
  SavedView,
  SavedViewId,
  SavedViewName,
  SavedViewNotFound,
  SavedViewScope,
  TaskQuery,
  TeamId,
  TeamNotFound,
  UserId
} from '../domain'
import { AuditLog, Ids, SavedViewRepository, TeamRepository, WorkTransaction } from './ports'
import { TaskQueries, type TaskPage } from './task-queries'

export const SavedViewView = Schema.Struct({
  id: SavedViewId,
  name: Schema.String,
  scope: SavedViewScope,
  query: TaskQuery,
  createdBy: UserId,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  /** When the person reading it starred it; their starred views are their Favourites. */
  starredAt: Schema.optionalKey(Schema.String)
})

export type SavedViewView = typeof SavedViewView.Type

/** The Saved Views a person can see: their own, their Teams' and every other Team's, and the Workspace's. */
export const SavedViewList = Schema.Struct({ items: Schema.Array(SavedViewView) })

export type SavedViewList = typeof SavedViewList.Type

export const SavedViewCreate = Schema.Struct({
  name: SavedViewName,
  /** A personal view is the creator's. */
  scope: Schema.Literals(['personal', 'team', 'workspace']),
  teamId: Schema.optionalKey(TeamId),
  query: TaskQuery
})

export const SavedViewUpdate = Schema.Struct({
  name: Schema.optionalKey(SavedViewName),
  query: Schema.optionalKey(TaskQuery)
})

export const SavedViewRun = Schema.Struct({
  query: Schema.optionalKey(TaskQuery),
  cursor: Schema.optionalKey(Schema.String),
  limit: Schema.optionalKey(
    Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 200 }))
  )
})

export const SavedViewStar = Schema.Struct({ starred: Schema.Boolean })

export const savedViewView = (view: SavedView, starredAt?: Date): SavedViewView => ({
  id: view.id,
  name: view.name,
  scope: view.scope,
  query: view.query,
  createdBy: view.createdBy,
  createdAt: view.createdAt.toISOString(),
  updatedAt: view.updatedAt.toISOString(),
  ...(starredAt === undefined ? undefined : { starredAt: starredAt.toISOString() })
})

type ViewRef = { readonly workspaceId: string; readonly viewId: SavedViewId; readonly person: UserId }

export class SavedViewQueries extends Context.Service<
  SavedViewQueries,
  {
    readonly list: (input: { readonly workspaceId: string; readonly person: UserId }) => Effect.Effect<SavedViewList>
    readonly get: (input: ViewRef) => Effect.Effect<SavedViewView, SavedViewNotFound>
    /** The view's query, or an edit of it not yet saved, run for the person. */
    readonly run: (input: ViewRef & typeof SavedViewRun.Type) => Effect.Effect<TaskPage, SavedViewNotFound>
  }
>()('@kitman/tasks/SavedViewQueries') {}

export class SavedViewCommands extends Context.Service<
  SavedViewCommands,
  {
    readonly create: (
      input: { readonly workspaceId: string; readonly person: UserId } & typeof SavedViewCreate.Type
    ) => Effect.Effect<SavedViewView, TeamNotFound>
    /** Anyone may edit a Team or Workspace view; a personal view only its owner. */
    readonly update: (input: ViewRef & typeof SavedViewUpdate.Type) => Effect.Effect<SavedViewView, SavedViewNotFound>
    readonly delete: (input: ViewRef) => Effect.Effect<void, SavedViewNotFound>
    /** Stars or unstars a view the person can see, for that person alone. */
    readonly star: (input: ViewRef & typeof SavedViewStar.Type) => Effect.Effect<SavedViewView, SavedViewNotFound>
  }
>()('@kitman/tasks/SavedViewCommands') {}

/** The view as the person sees it, with their star. */
const starredView = (views: typeof SavedViewRepository.Service, input: ViewRef, view: SavedView) =>
  Effect.map(views.starsOf(input), stars => savedViewView(view, stars.get(view.id)))

/** A personal view someone else owns is not found, so its existence is not given away. */
const visibleView = (views: typeof SavedViewRepository.Service, input: ViewRef) =>
  Effect.flatMap(views.find(input.viewId), found =>
    Option.isSome(found) && found.value.workspaceId === input.workspaceId && canSeeSavedView(found.value, input.person)
      ? Effect.succeed(found.value)
      : Effect.fail(new SavedViewNotFound({ viewId: input.viewId }))
  )

export const SavedViewQueriesLive = Layer.effect(
  SavedViewQueries,
  Effect.gen(function* () {
    const views = yield* SavedViewRepository
    const tasks = yield* TaskQueries

    return SavedViewQueries.of({
      list: input =>
        Effect.map(Effect.all([views.inWorkspace(input.workspaceId), views.starsOf(input)]), ([found, stars]) => ({
          items: found
            .filter(view => canSeeSavedView(view, input.person))
            .map(view => savedViewView(view, stars.get(view.id)))
        })),
      get: input => Effect.flatMap(visibleView(views, input), view => starredView(views, input, view)),
      run: Effect.fn('SavedViewQueries.run')(function* (input) {
        const view = yield* visibleView(views, input)

        return yield* tasks.query({
          workspaceId: input.workspaceId,
          query: input.query ?? view.query,
          person: input.person,
          ...(input.cursor === undefined ? undefined : { cursor: input.cursor }),
          ...(input.limit === undefined ? undefined : { limit: input.limit })
        })
      })
    })
  })
)

export const SavedViewCommandsLive = Layer.effect(
  SavedViewCommands,
  Effect.gen(function* () {
    const views = yield* SavedViewRepository
    const teams = yield* TeamRepository
    const transaction = yield* WorkTransaction
    const ids = yield* Ids
    const audit = yield* AuditLog

    const recorded = (person: UserId, verb: string, view: SavedView) =>
      audit.record({
        workspaceId: view.workspaceId,
        actor: { type: 'human', id: person },
        action: `saved_view.${verb}`,
        entity: { type: 'saved_view', id: view.id }
      })

    const scopeOf = (input: Parameters<typeof SavedViewCommands.Service.create>[0]) =>
      Effect.gen(function* () {
        switch (input.scope) {
          case 'personal':
            return { kind: 'personal', userId: input.person } as const
          case 'workspace':
            return { kind: 'workspace' } as const
          case 'team': {
            const team = input.teamId === undefined ? undefined : Option.getOrUndefined(yield* teams.find(input.teamId))

            if (team === undefined || team.workspaceId !== input.workspaceId)
              return yield* new TeamNotFound({ teamId: input.teamId ?? '' })

            return { kind: 'team', teamId: team.id } as const
          }
        }
      })

    return SavedViewCommands.of({
      create: Effect.fn('SavedViewCommands.create')(function* (input) {
        const scope = yield* scopeOf(input)
        const now = yield* currentDate

        const view = new SavedView({
          id: SavedViewId.make(yield* ids.next),
          workspaceId: input.workspaceId,
          name: input.name,
          scope,
          query: input.query,
          createdBy: input.person,
          createdAt: now,
          updatedAt: now
        })

        yield* transaction.run(Effect.andThen(views.insert(view), recorded(input.person, 'created', view)))

        return savedViewView(view)
      }),
      update: Effect.fn('SavedViewCommands.update')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const current = yield* visibleView(views, input)

            const next = new SavedView({
              id: current.id,
              workspaceId: current.workspaceId,
              name: input.name ?? current.name,
              scope: current.scope,
              query: input.query ?? current.query,
              createdBy: current.createdBy,
              createdAt: current.createdAt,
              updatedAt: yield* currentDate
            })

            yield* views.update(next)
            yield* recorded(input.person, 'updated', next)

            return yield* starredView(views, input, next)
          })
        )
      }),
      delete: Effect.fn('SavedViewCommands.delete')(function* (input) {
        return yield* transaction.run(
          Effect.flatMap(visibleView(views, input), view =>
            Effect.andThen(views.delete(view.id), recorded(input.person, 'deleted', view))
          )
        )
      }),
      star: Effect.fn('SavedViewCommands.star')(function* (input) {
        const view = yield* visibleView(views, input)

        yield* views.setStar({ viewId: view.id, person: input.person, starred: input.starred, at: yield* currentDate })

        return yield* starredView(views, input, view)
      })
    })
  })
)
