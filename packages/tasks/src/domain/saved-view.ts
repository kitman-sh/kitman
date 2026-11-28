import * as Schema from 'effect/Schema'
import { TeamId, UserId } from './ids'
import { TaskQuery } from './task-query'

export const SavedViewId = Schema.String.pipe(Schema.brand('SavedViewId'))

export type SavedViewId = typeof SavedViewId.Type

export const SavedViewName = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(80))

export const SavedViewScope = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('personal'), userId: UserId }),
  Schema.Struct({ kind: Schema.Literal('team'), teamId: TeamId }),
  Schema.Struct({ kind: Schema.Literal('workspace') })
])

export type SavedViewScope = typeof SavedViewScope.Type

/** A named query for its owner, a Team or the Workspace. */
export class SavedView extends Schema.Class<SavedView>('SavedView')({
  id: SavedViewId,
  workspaceId: Schema.String,
  name: SavedViewName,
  scope: SavedViewScope,
  query: TaskQuery,
  createdBy: UserId,
  createdAt: Schema.Date,
  updatedAt: Schema.Date
}) {}

export class SavedViewNotFound extends Schema.TaggedError<SavedViewNotFound>()('SavedViewNotFound', {
  viewId: Schema.String
}) {
  override get message() {
    return 'Saved View not found'
  }
}

/** A personal view is its owner's alone; anyone may see and edit a Team or Workspace view. */
export const canSeeSavedView = (view: Pick<SavedView, 'scope'>, person: UserId) =>
  view.scope.kind !== 'personal' || view.scope.userId === person
