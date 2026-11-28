import * as Schema from 'effect/Schema'

/**
 * What an earlier Run left on a Task: its open ChangeRequest and branch, which a new write Run on the Task continues.
 * Kitman adds it to the Input of a Loop that declares `continuing: Schema.optional(Continuing)`.
 */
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

/** Tells an agent what is already on the branch it starts from, and where to find what was left unsettled. */
export const continuingBrief = (continuing: Continuing) =>
  [
    `This continues the work on ${continuing.branch}, whose ChangeRequest is ${continuing.url}. Build on what is there; do not start over.`,
    ...(continuing.lastRunId === undefined
      ? []
      : [
          `The last Run on it, ${continuing.lastRunId}, ended ${continuing.lastRunStatus ?? 'unfinished'}${continuing.lastRunSummary === undefined ? '' : `: ${continuing.lastRunSummary}`}.`
        ]),
    ...(continuing.revision === undefined
      ? []
      : [
          `It last pushed ${continuing.revision}. If the branch head is newer, someone pushed since: read \`git log ${continuing.revision}..HEAD\` first and keep their work.`
        ]),
    "The ChangeRequest's description lists what was left unsettled; settle those first."
  ].join('\n')
