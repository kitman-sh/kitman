import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import {
  defaultLabelColor,
  Label,
  LabelColor,
  LabelId,
  LabelName,
  LabelNameTaken,
  labelNameTaken,
  LabelNotFound,
  type Actor
} from '../domain'
import { AuditLog, Ids, LabelRepository, WorkTransaction } from './ports'

export const LabelView = Schema.Struct({
  id: LabelId,
  name: Schema.String,
  color: Schema.String,
  description: Schema.optionalKey(Schema.String)
})

export type LabelView = typeof LabelView.Type

export const LabelList = Schema.Struct({ items: Schema.Array(LabelView) })

export type LabelList = typeof LabelList.Type

/** A new Label; it gets a colour of its own when none is given. */
export const LabelCreate = Schema.Struct({
  name: LabelName,
  color: Schema.optionalKey(LabelColor),
  description: Schema.optionalKey(Schema.String)
})

/** A change to a Label; an empty description removes it. */
export const LabelUpdate = Schema.Struct({
  name: Schema.optionalKey(LabelName),
  color: Schema.optionalKey(LabelColor),
  description: Schema.optionalKey(Schema.String)
})

export const labelView = (label: Label): LabelView => ({
  id: label.id,
  name: label.name,
  color: label.color,
  ...(label.description === undefined ? undefined : { description: label.description })
})

type InWorkspace = { readonly workspaceId: string }

type ByActor = InWorkspace & { readonly actor: Actor }

export class LabelQueries extends Context.Service<
  LabelQueries,
  { readonly list: (input: InWorkspace) => Effect.Effect<LabelList> }
>()('@kitman/tasks/LabelQueries') {}

export class LabelCommands extends Context.Service<
  LabelCommands,
  {
    readonly create: (input: ByActor & typeof LabelCreate.Type) => Effect.Effect<LabelView, LabelNameTaken>
    readonly update: (
      input: ByActor & { readonly labelId: LabelId } & typeof LabelUpdate.Type
    ) => Effect.Effect<LabelView, LabelNotFound | LabelNameTaken>
    /** Deletes the Label and takes it off its Tasks. */
    readonly delete: (input: ByActor & { readonly labelId: LabelId }) => Effect.Effect<void, LabelNotFound>
  }
>()('@kitman/tasks/LabelCommands') {}

export const LabelQueriesLive = Layer.effect(
  LabelQueries,
  Effect.map(LabelRepository, labels =>
    LabelQueries.of({
      list: input => Effect.map(labels.inWorkspace(input.workspaceId), items => ({ items: items.map(labelView) }))
    })
  )
)

export const LabelCommandsLive = Layer.effect(
  LabelCommands,
  Effect.gen(function* () {
    const labels = yield* LabelRepository
    const transaction = yield* WorkTransaction
    const ids = yield* Ids
    const audit = yield* AuditLog

    const recorded = (input: ByActor, verb: string, labelId: LabelId) =>
      audit.record({
        workspaceId: input.workspaceId,
        actor: input.actor,
        action: `label.${verb}`,
        entity: { type: 'label', id: labelId }
      })

    const labelIn = (workspaceId: string, labelId: LabelId) =>
      Effect.flatMap(labels.find(labelId), found =>
        Option.isSome(found) && found.value.workspaceId === workspaceId
          ? Effect.succeed(found.value)
          : Effect.fail(new LabelNotFound({ labelId }))
      )

    const refuseTaken = (workspaceId: string, name: string, labelId?: LabelId) =>
      Effect.flatMap(labels.inWorkspace(workspaceId), existing =>
        labelNameTaken(existing, name, labelId) ? Effect.fail(new LabelNameTaken({ labelName: name })) : Effect.void
      )

    return LabelCommands.of({
      create: Effect.fn('LabelCommands.create')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            yield* refuseTaken(input.workspaceId, input.name)

            const label = new Label({
              id: LabelId.make(yield* ids.next),
              workspaceId: input.workspaceId,
              name: input.name,
              color: input.color ?? defaultLabelColor(input.name),
              ...(input.description === undefined || input.description === ''
                ? undefined
                : { description: input.description })
            })

            yield* labels.insert(label)
            yield* recorded(input, 'created', label.id)

            return labelView(label)
          })
        )
      }),
      update: Effect.fn('LabelCommands.update')(function* (input) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const current = yield* labelIn(input.workspaceId, input.labelId)
            const { description: _, ...label } = current

            if (input.name !== undefined) yield* refuseTaken(input.workspaceId, input.name, input.labelId)

            const description = input.description ?? current.description

            const next = new Label({
              ...label,
              ...(input.name === undefined ? undefined : { name: input.name }),
              ...(input.color === undefined ? undefined : { color: input.color }),
              ...(description === undefined || description === '' ? undefined : { description })
            })

            yield* labels.update(next)
            yield* recorded(input, 'updated', next.id)

            return labelView(next)
          })
        )
      }),
      delete: Effect.fn('LabelCommands.delete')(function* (input) {
        return yield* transaction.run(
          Effect.flatMap(labelIn(input.workspaceId, input.labelId), label =>
            Effect.andThen(labels.delete(label.id), recorded(input, 'deleted', label.id))
          )
        )
      })
    })
  })
)
