import {
  ApproveChangeRequestResult,
  ChangeRequestResult,
  LoopOutcome,
  MergedFinding,
  ResolvedDeliveryTarget,
  WorkDomain
} from '@kitman-sh/sdk/loop'
import * as Schema from 'effect/Schema'
import * as Struct from 'effect/Struct'
import { Conclusion } from './conclusion'
import { DeliveryFields } from './delivery'
import { SurfaceLook } from './look'
import { OutOfScopeFinding, outOfScopeCase } from './out-of-scope'
import { ReviewedScope } from './reviewed-scope'
import { ConductorOutput } from './conductor-output'
import { TaskSplitEntry, taskSplitAskedField, taskSplitField } from './task-split'
import { ShortStatement } from './text-limits'

/** A follow-up Task that lists a Build's minor findings. */
export const MinorsTask = Schema.Struct({ taskId: Schema.String, taskKey: Schema.String })

/** The follow-up Task a Build listed its minors in. */
export const FiledMinors = Schema.Struct({
  ...MinorsTask.fields,
  added: Schema.Int.annotate({
    description: 'The acceptance criteria this Build, and the Rebuilds it took, added to it.'
  }),
  unfiled: Schema.optionalKey(Schema.Int).annotate({
    description: "How many of this Build's minor findings no Task lists; absent when there is none."
  })
})

export const BuildInput = Schema.Struct({
  words: Schema.optional(Schema.String).annotate({ description: 'What to build, when no Task says it.' }),
  taskId: Schema.optional(Schema.String).annotate({
    description: 'The Task to build; its title, description and Acceptance Criteria say what to build.'
  }),
  repoBindingId: Schema.optional(Schema.String).annotate({
    description: "The repository to build in; the Task's, else the Team's default, when left out."
  }),
  branch: Schema.optional(Schema.String).annotate({
    description:
      "The base branch; the repository's default branch when left out. Kitman reads an earlier Run's branch as where the Build starts and puts the branch it merges into here instead."
  }),
  revision: Schema.optional(Schema.String).annotate({
    description: 'Where to start; the head of `branch` when left out.'
  }),
  outcome: Schema.optional(LoopOutcome).annotate({
    description:
      'The Outcome the change must prove, such as feature or bug; read from the Task or the words when left out.'
  }),
  domain: Schema.optional(WorkDomain).annotate({
    description:
      'Primary work domain of the change (frontend, design, backend, devops, performance, general); overrides automatic inference when set.'
  }),
  maxRounds: Schema.optional(Schema.Int).annotate({
    description: 'Review rounds before the rally stops; 3 when left out.'
  }),
  land: Schema.optional(Schema.Boolean).annotate({
    description:
      'Sees the ChangeRequest through to merge with Conductor once it opens; false leaves it open for a person.'
  }),
  changeRequestId: Schema.optional(Schema.String).annotate({
    description:
      "An open ChangeRequest to fix forward on: the Run works its branch, never force-pushing, and reports in one comment on it, leaving the ChangeRequest's title and description to its author."
  }),
  maxRebuilds: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description:
      'How many more Builds an unattended full-auto Run starts on its ChangeRequest while review findings still stand, before it fails with them; 1 when left out. None starts after Review rounds that were not converging.'
  }),
  reviewed: Schema.optional(Schema.String).annotate({
    description:
      'The head an earlier review read, whose `earlier` findings this Build fixes: its first review reviews the fix.'
  }),
  earlier: Schema.optional(Schema.Array(MergedFinding)).annotate({
    description: "An earlier review's open findings, which this Build fixes and its first review checks."
  }),
  outOfScopeFindings: Schema.optional(Schema.Array(OutOfScopeFinding)).annotate({
    description: "Earlier reviews' findings kept apart as out of scope, which this Build's reviews keep apart too."
  }),
  taskOutOfScope: Schema.optional(Schema.Array(Schema.String)).annotate({
    description:
      "The Task's Out of scope list, which the implementer does not build; Kitman sets it when the Run starts."
  }),
  scope: Schema.optional(ReviewedScope).annotate({
    description: "That earlier review's scope judgement, whose unmet items this Build's first review judges again."
  }),
  judgedCriteria: Schema.optional(Schema.Array(Schema.String)).annotate({
    description:
      "The Task's acceptance criteria that earlier review judged; when the Task has others, this Build's first review judges them afresh."
  }),
  minorsTask: Schema.optional(MinorsTask).annotate({
    description:
      'The follow-up Task an earlier Build on this ChangeRequest filed its minor findings in, which this Build names in its report.'
  }),
  planReviewed: Schema.optional(Schema.Boolean).annotate({
    description:
      'Plan review passed the Task, and this is its first implementation, which the `planned-implementer` makes; Kitman sets it when the Run starts.'
  }),
  taskSplit: taskSplitField,
  taskSplitAsked: taskSplitAskedField,
  ...DeliveryFields
})

/** The implementer's answer to one acceptance criterion of the Task. */
export const CriterionAnswer = Schema.Struct({
  criterion: Schema.String,
  status: Schema.Literals(['met', 'after_merge', 'not_met', 'split']),
  /** The test or file that shows it met, or why it is after merge or not met. */
  detail: ShortStatement,
  ...outOfScopeCase
})

export type CriterionAnswer = typeof CriterionAnswer.Type

const splitField = Schema.optional(Schema.Array(TaskSplitEntry)).annotate({
  description:
    "Each split-off Task with the Task's acceptance criteria it took, from this Build's split and the Task's earlier ones; absent without a split."
})

/** A Build that opened or fixed forward a ChangeRequest. */
export const ChangeBuilt = Schema.Struct({
  changeRequest: ChangeRequestResult.annotate({ description: 'The ChangeRequest the Build opened or fixed forward.' }),
  revision: Schema.String.annotate({ description: 'The head commit the Build pushed.' }),
  tree: Schema.String.annotate({
    description: 'The tree of that head, which verifications and reviews key their evidence on.'
  }),
  settled: Schema.Boolean.annotate({ description: 'Whether the review rally ended with nothing left standing.' }),
  unsettled: Schema.Array(Schema.String).annotate({
    description:
      'What still stands when the rally ended, one line each, and that no Conductor could start to land the change.'
  }),
  rounds: Schema.Int.annotate({ description: 'Review rounds the rally ran.' }),
  stopped: Schema.Literals(['settled', 'dispute_stands', 'findings_returned', 'round_cap']).annotate({
    description: 'Why the rally stopped: settled, a dispute stands, findings were returned, or the round cap.'
  }),
  criteria: Schema.Array(CriterionAnswer).annotate({
    description: 'Each Acceptance Criterion with whether the change meets it, after merge, or not, and what shows it.'
  }),
  conclusion: Schema.optional(Conclusion).annotate({
    description: 'What an investigation found, with its sources, as the last fix left it; absent for any other Outcome.'
  }),
  notRun: Schema.optional(Schema.Array(Schema.String)).annotate({
    description: 'Why each head test verify never ran is unverified; absent when it ran them all.'
  }),
  afterMerge: Schema.optional(
    Schema.Array(Schema.Struct({ criterion: Schema.String, detail: Schema.String }))
  ).annotate({
    description:
      "Each criterion the implementer answered after merge and the last review confirmed, with the implementer's detail; absent when there is none."
  }),
  findings: Schema.optional(Schema.Array(MergedFinding)).annotate({
    description: "The last review's code findings still open or disputed, which a Build fixing them takes as `earlier`."
  }),
  outOfScopeFindings: Schema.optional(Schema.Array(OutOfScopeFinding)).annotate({
    description: "The reviews' findings kept apart as out of scope, which a Build fixing what it left takes as its own."
  }),
  scope: Schema.optional(ReviewedScope).annotate({
    description: "The last review's scope judgement, which a Build fixing what it left takes as `scope`."
  }),
  blockingCounts: Schema.optional(Schema.Array(Schema.Int)).annotate({
    description: "Each Review round's blocking count, first to last, which decides whether a Rebuild may follow."
  }),
  judgedCriteria: Schema.optional(Schema.Array(Schema.String)).annotate({
    description:
      "The Task's acceptance criteria as Kitman read them for the last review, which judged them; absent for a Build without a Task."
  }),
  look: Schema.optional(Schema.Array(SurfaceLook)).annotate({
    description:
      'What the last review round saw of each Surface the change touches, before and after it, as Run Files; absent when it touches none.'
  }),
  followUp: Schema.optional(FiledMinors).annotate({
    description: 'The follow-up Task that lists the minor findings Review left; absent when the Build knows of none.'
  }),
  approval: Schema.optional(ApproveChangeRequestResult).annotate({
    description: "Whether the last Review's approval was recorded, or why not, when nothing was left unsettled."
  }),
  landed: Schema.optional(ConductorOutput).annotate({
    description: 'What Conductor did with the ChangeRequest, when the Build was told to land it.'
  }),
  showTasks: Schema.optional(
    Schema.Array(Schema.Struct({ criterion: Schema.String, taskId: Schema.String, taskKey: Schema.String }))
  ).annotate({
    description:
      'The "Show: <criterion>" Task filed for each after-merge criterion once the change merged; absent when none was filed.'
  }),
  split: splitField,
  next: Schema.Struct({ changeRequestId: Schema.String }).annotate({
    description: 'The input its Conductor and Review offers start from.'
  }),
  deliversTo: Schema.optional(ResolvedDeliveryTarget).annotate({
    description: "Where the Run's delivery landed and the layer it came from."
  })
})

/** The head ended at the base, or a rebuild found its ChangeRequest's change already on the target, so nothing landed. */
export const NothingToDo = Schema.Struct({
  status: Schema.Literal('nothing_to_do').annotate({
    description:
      "Nothing needed changing: the implementer changed nothing, a fix reverted the change, or a rebuild found the ChangeRequest's change already on its target."
  }),
  summary: Schema.String.annotate({
    description: "The implementer's summary, the evidence that nothing needed changing."
  }),
  claims: Schema.Array(Schema.String).annotate({
    description: "The implementer's claims, which Kitman has not checked."
  }),
  criteria: Schema.Array(CriterionAnswer).annotate({
    description: "The implementer's answer to each Acceptance Criterion."
  }),
  conclusion: Schema.optional(Conclusion).annotate({
    description: 'What an investigation found, with its sources; absent for any other Outcome.'
  }),
  revision: Schema.String.annotate({ description: 'The head, which is the base.' }),
  tree: Schema.String.annotate({ description: 'The tree of that head.' }),
  reverted: Schema.optionalKey(Schema.Boolean).annotate({
    description: "True when a fix after a review returned the head to the base, reverting the implementer's change."
  }),
  split: splitField,
  changeRequest: Schema.optionalKey(ChangeRequestResult).annotate({
    description: 'The open ChangeRequest a rebuild found with nothing left on it, for a person to close.'
  })
})

export const BuildOutput = Schema.Union([ChangeBuilt, NothingToDo])

export type BuildOutput = typeof BuildOutput.Type

export const isNothingToDo = (output: BuildOutput): output is typeof NothingToDo.Type => 'status' in output

/** What a Build made, less its ChangeRequest and landing: a rebuild on that ChangeRequest replaces it. */
export const Built = Schema.Struct(Struct.omit(ChangeBuilt.fields, ['changeRequest', 'landed', 'showTasks', 'next']))

export const taskOf = (words: string | undefined) =>
  words === undefined ? 'the Task your brief describes.' : `this: ${words}`
