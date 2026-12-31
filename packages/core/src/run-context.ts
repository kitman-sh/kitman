import * as Schema from 'effect/Schema'
import { Id } from './common'
import { RunContextProjectField } from './mission-persisted-values'
import { ResolvedReleaseTrigger } from './release-trigger'
import { BaseBranchLayer } from './target-branch'
import { DeliveryMode } from './team-context'
import { TaskOutcome } from './task-outcome'

/** What an earlier Run left on a Task: its open ChangeRequest and branch, which a new write Run on the Task continues. */
export const Continuing = Schema.Struct({
  changeRequestId: Schema.String,
  /** The forge's number for the ChangeRequest. */
  number: Schema.String,
  url: Schema.String,
  branch: Schema.String,
  /** The branch the ChangeRequest merges into. */
  targetBranch: Schema.String,
  /** The repository's default branch, which a Task's change lands on. */
  defaultBranch: Schema.optional(Schema.String),
  /** The branch head the earlier Run last pushed; the forge's may be newer if someone pushed since. */
  revision: Schema.optional(Schema.String),
  lastRunId: Schema.optional(Schema.String),
  lastRunStatus: Schema.optional(Schema.String),
  lastRunSummary: Schema.optional(Schema.String)
})

export type Continuing = typeof Continuing.Type

/** A Milestone; its name is left out when a reader of the Run may not read it. */
const Named = Schema.Struct({ id: Id, name: Schema.optionalKey(Schema.String) })

/** Whether a person started the Run, or the Run it is a Child of: a Schedule or an Event attends to nothing. */
const attended = { attended: Schema.Boolean }

export const RunStarter = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('person'), userId: Id, ...attended }),
  Schema.Struct({
    kind: Schema.Literal('event'),
    eventId: Id,
    type: Schema.String,
    payload: Schema.Record(Schema.String, Schema.Json),
    /** The name of the When Clause that matched it. */
    whenClause: Schema.optionalKey(Schema.String),
    ...attended
  }),
  Schema.Struct({ kind: Schema.Literal('schedule'), scheduleId: Id, eventId: Id, ...attended }),
  Schema.Struct({ kind: Schema.Literal('run'), runId: Id, ...attended })
])

export type RunStarter = (typeof RunStarter)['Type']

/**
 * What is true of a Run when Kitman admitted it, kept with the Run so every replay reads the same. A field is left out
 * when the Run has none: no Task, no Team or no repository.
 */
export const RunContext = Schema.Struct({
  /** The Run's own id. */
  runId: Schema.optionalKey(Id),
  /** The root Run id of this Run's lineage (`runId` when top-level). */
  rootRunId: Schema.optionalKey(Id),
  /** Its key and title are left out when a reader of the Run may not read the Task. */
  task: Schema.optionalKey(
    Schema.Struct({
      id: Id,
      key: Schema.optionalKey(Schema.String),
      title: Schema.optionalKey(Schema.String),
      type: Schema.Struct({ id: Id, name: Schema.String }),
      outcome: Schema.optionalKey(TaskOutcome)
    })
  ),
  ...RunContextProjectField,
  /** The Vision the Run works for: its Mission's, or the one it was started for. */
  vision: Schema.optionalKey(Schema.Struct({ id: Id, name: Schema.optionalKey(Schema.String) })),
  milestone: Schema.optionalKey(Named),
  team: Schema.optionalKey(Schema.Struct({ id: Id, key: Schema.String, delivery: DeliveryMode })),
  repository: Schema.optionalKey(
    Schema.Struct({
      repoBinding: Schema.Struct({
        id: Id,
        provider: Schema.String,
        host: Schema.String,
        owner: Schema.String,
        name: Schema.String,
        pathPrefix: Schema.optionalKey(Schema.String)
      }),
      defaultBranch: Schema.String
    })
  ),
  /** The Run's own branch. */
  branch: Schema.optionalKey(Schema.String),
  /** Where the Run starts and its ChangeRequest merges, and the layer that chose it. */
  baseBranch: Schema.optionalKey(Schema.Struct({ branch: Schema.String, layer: BaseBranchLayer })),
  startedBy: RunStarter,
  /** When Release runs for the Run's work, and the layer that said so. */
  releaseTrigger: ResolvedReleaseTrigger,
  /** The open ChangeRequest a write Run continues on its branch. */
  continuing: Schema.optionalKey(Continuing)
})

export type RunContext = (typeof RunContext)['Type']
